import { Router } from "express";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../firebaseAdmin.js";
import { COLLECTIONS } from "../constants/collections.js";
import { requireAuth, loadCallerProfile } from "../middleware/auth.js";
import { isClassroomUnlocked, isEnrolled } from "../services/participantQuests.js";

// Staff placing or moving an enrolled participant in a batch (a participant's
// own choice is locked once made, so this is how it is changed). Runs here so
// the seat count stays exact when several people act at once.
const router = Router();

const ALLOWED_ROLES = ["super_admin", "admin", "youth_coordinator"];

router.post("/assign", requireAuth, loadCallerProfile, async (req, res) => {
  if (!ALLOWED_ROLES.includes(req.callerProfile.role)) {
    return res.status(403).json({ error: "Only a Youth Coordinator or admin can assign batches." });
  }

  const { participantId, batchId } = req.body || {};

  if (!participantId || typeof participantId !== "string") {
    return res.status(400).json({ error: "participantId is required." });
  }

  if (batchId !== null && batchId !== undefined && typeof batchId !== "string") {
    return res.status(400).json({ error: "batchId must be a batch id, or null to remove the batch." });
  }

  const participantRef = db.collection(COLLECTIONS.PARTICIPANTS).doc(participantId);

  try {
    const outcome = await db.runTransaction(async (transaction) => {
      const participantSnap = await transaction.get(participantRef);

      if (!participantSnap.exists) return { status: "participant_not_found" };

      const participant = participantSnap.data();

      if (!isEnrolled(participant)) return { status: "not_enrolled" };

      const currentId = participant.batch_id || "";
      const targetId = batchId || "";

      if (currentId === targetId) return { status: "unchanged" };

      const [currentSnap, targetSnap] = await Promise.all([
        currentId ? transaction.get(db.collection(COLLECTIONS.BATCHES).doc(currentId)) : null,
        targetId ? transaction.get(db.collection(COLLECTIONS.BATCHES).doc(targetId)) : null,
      ]);

      let target = null;

      if (targetId) {
        if (!targetSnap.exists) return { status: "batch_not_found" };

        target = targetSnap.data();

        if (
          target.cohort_id !== participant.cohort_id ||
          target.approval_status !== "Approved" ||
          target.is_deleted === true
        ) {
          return { status: "batch_not_available" };
        }

        if ((Number(target.enrolled_count) || 0) >= (Number(target.capacity) || 0)) {
          return { status: "full" };
        }
      }

      const now = FieldValue.serverTimestamp();

      if (currentSnap?.exists) {
        transaction.update(currentSnap.ref, {
          enrolled_count: Math.max(0, (Number(currentSnap.data().enrolled_count) || 0) - 1),
          updated_at: now,
        });
      }

      if (targetSnap?.exists) {
        transaction.update(targetSnap.ref, {
          enrolled_count: (Number(target.enrolled_count) || 0) + 1,
          updated_at: now,
        });
      }

      const unlocked = isClassroomUnlocked({
        batchId: targetId,
        preAssessmentStatus: participant.pre_assessment_status,
      });

      transaction.update(participantRef, {
        batch_id: targetId,
        batch_name: target?.name || "",
        batch_selected_at: targetId ? now : null,
        batch_selected_by: targetId ? `staff: ${req.callerProfile.email}` : "",
        classroom_unlocked: unlocked,
        ...(unlocked && !participant.classroom_unlocked ? { classroom_unlocked_at: now } : {}),
        updated_at: now,
      });

      return { status: targetId ? "assigned" : "removed", name: target?.name || "" };
    });

    const failures = {
      participant_not_found: [404, "Participant not found."],
      not_enrolled: [400, "Only enrolled participants can be placed in a batch."],
      unchanged: [200, null],
      batch_not_found: [404, "That batch does not exist."],
      batch_not_available: [400, "That batch is not approved for this participant's cohort."],
      full: [409, "That batch is full."],
    };

    const failure = failures[outcome.status];

    if (failure && failure[1]) return res.status(failure[0]).json({ error: failure[1] });

    return res.status(200).json({ success: true, ...outcome });
  } catch (err) {
    console.error("Assign batch failed:", err);
    return res.status(500).json({ error: "Failed to assign the batch." });
  }
});

export default router;
