import { Router } from "express";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../firebaseAdmin.js";
import { COLLECTIONS } from "../constants/collections.js";
import { requireAuth, loadCallerProfile } from "../middleware/auth.js";
import { CHAMPION_ROLES, getChampionRoles } from "../constants/champions.js";
import {
  SEATS,
  SESSION_COUNT,
  cleanSessionInput,
  isValidSessionNumber,
} from "../constants/classroom.js";
import {
  freeSeat,
  loadSessions,
  sendOutcome,
  sessionRef,
  stepSessions,
  takeSeat,
} from "../services/classroom.js";

// Staff side of the classroom: writing the 10 sessions of a cohort, placing or
// removing Facilitators / Co-Facilitators, and opening or closing a batch's
// sessions. Youth Coordinator, admin and super admin only.
const router = Router();

const ALLOWED_ROLES = ["super_admin", "admin", "youth_coordinator"];

router.use(requireAuth, loadCallerProfile, (req, res, next) => {
  if (!ALLOWED_ROLES.includes(req.callerProfile.role)) {
    return res.status(403).json({ error: "Only a Youth Coordinator or admin can manage the classroom." });
  }

  return next();
});

const SEAT_ROLE = {
  [SEATS.FACILITATOR]: CHAMPION_ROLES.FACILITATOR,
  [SEATS.CO_FACILITATOR]: CHAMPION_ROLES.CO_FACILITATOR,
};

const actor = (req) => `staff: ${req.callerProfile.email}`;

const cohortExists = async (cohortId) => (await db.collection(COLLECTIONS.COHORTS).doc(cohortId).get()).exists;

// Write one session of a cohort (the same topics serve its Morning and Evening
// batches).
router.put("/cohorts/:cohortId/sessions/:number", async (req, res) => {
  const number = Number(req.params.number);

  if (!isValidSessionNumber(number)) {
    return res.status(400).json({ error: `Session number must be 1 to ${SESSION_COUNT}.` });
  }

  const cleaned = cleanSessionInput(req.body);

  if (cleaned.error) return res.status(400).json({ error: cleaned.error });

  try {
    if (!(await cohortExists(req.params.cohortId))) {
      return res.status(404).json({ error: "Cohort not found." });
    }

    await sessionRef(req.params.cohortId, number).set(
      {
        cohort_id: req.params.cohortId,
        session_number: number,
        ...cleaned.value,
        updated_by: actor(req),
        updated_at: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );

    return res.status(200).json({ success: true });
  } catch (err) {
    console.error("Failed to save a session:", err);
    return res.status(500).json({ error: "Failed to save the session." });
  }
});

// Copy the sessions another cohort already has, so the same 10 topics do not
// have to be typed again. Sessions that have no title in the source are
// skipped, and what the target already has for the others is replaced.
router.post("/cohorts/:cohortId/sessions/copy", async (req, res) => {
  const sourceId = req.body?.sourceCohortId;

  if (!sourceId || typeof sourceId !== "string" || sourceId === req.params.cohortId) {
    return res.status(400).json({ error: "Choose a different cohort to copy from." });
  }

  try {
    if (!(await cohortExists(req.params.cohortId))) {
      return res.status(404).json({ error: "Cohort not found." });
    }

    const source = (await loadSessions(sourceId)).filter((session) => session.title);

    if (source.length === 0) {
      return res.status(400).json({ error: "That cohort has no sessions to copy yet." });
    }

    const batch = db.batch();

    source.forEach((session) => {
      batch.set(
        sessionRef(req.params.cohortId, session.number),
        {
          cohort_id: req.params.cohortId,
          session_number: session.number,
          title: session.title,
          description: session.description,
          details: session.details,
          materials: session.materials,
          updated_by: `${actor(req)} (copied)`,
          updated_at: FieldValue.serverTimestamp(),
        },
        { merge: true }
      );
    });

    await batch.commit();

    return res.status(200).json({ success: true, copied: source.length });
  } catch (err) {
    console.error("Failed to copy sessions:", err);
    return res.status(500).json({ error: "Failed to copy the sessions." });
  }
});

// Place a champion in a seat of a batch.
router.post("/batches/:batchId/facilitators", async (req, res) => {
  const { championId, seat } = req.body || {};

  if (!SEAT_ROLE[seat]) {
    return res.status(400).json({ error: 'seat must be "facilitator" or "co_facilitator".' });
  }

  if (!championId || typeof championId !== "string") {
    return res.status(400).json({ error: "championId is required." });
  }

  try {
    const snap = await db.collection(COLLECTIONS.CHAMPIONS_POOL).doc(championId).get();

    if (!snap.exists) return res.status(404).json({ error: "That champion does not exist." });

    const champion = snap.data();

    if (champion.member_status !== "Active" || champion.account_status !== "Active") {
      return res.status(400).json({ error: "That champion's account is not active." });
    }

    if (!getChampionRoles(champion).includes(SEAT_ROLE[seat])) {
      return res.status(400).json({ error: "That champion does not hold the role for this seat." });
    }

    const outcome = await takeSeat({
      batchId: req.params.batchId,
      seat,
      champion: { id: snap.id, name: champion.name },
      assignedBy: actor(req),
    });

    return sendOutcome(res, outcome, {
      seat_taken: [409, "That seat is taken. Remove the current person first."],
      already_in_batch: [409, "That champion already holds the other seat in this batch."],
    });
  } catch (err) {
    console.error("Failed to assign a champion:", err);
    return res.status(500).json({ error: "Failed to assign the champion." });
  }
});

router.post("/batches/:batchId/facilitators/remove", async (req, res) => {
  const { seat } = req.body || {};

  if (!SEAT_ROLE[seat]) {
    return res.status(400).json({ error: 'seat must be "facilitator" or "co_facilitator".' });
  }

  try {
    return sendOutcome(res, await freeSeat({ batchId: req.params.batchId, seat }));
  } catch (err) {
    console.error("Failed to remove a champion:", err);
    return res.status(500).json({ error: "Failed to remove the champion." });
  }
});

// Open the next session of a batch, or close the latest one again (for a
// mistake).
router.post("/batches/:batchId/sessions", async (req, res) => {
  const { action } = req.body || {};

  if (action !== "open" && action !== "close") {
    return res.status(400).json({ error: 'action must be "open" or "close".' });
  }

  try {
    const outcome = await stepSessions({
      batchId: req.params.batchId,
      action,
      openedBy: actor(req),
    });

    return sendOutcome(res, outcome);
  } catch (err) {
    console.error("Failed to change the open sessions:", err);
    return res.status(500).json({ error: "Failed to update the sessions." });
  }
});

export default router;
