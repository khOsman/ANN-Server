import { Router } from "express";
import { FieldValue } from "firebase-admin/firestore";
import { db } from "../firebaseAdmin.js";
import { COLLECTIONS } from "../constants/collections.js";
import { requireAuth, requireParticipant } from "../middleware/auth.js";
import {
  ANSWER_KEY,
  ASSESSMENT_QUESTIONS,
  MAX_TEXT_ANSWER_LENGTH,
} from "../constants/assessment.js";
import {
  PRE_ASSESSMENT_COMPLETED,
  isClassroomUnlocked,
  isEnrolled,
} from "../services/participantQuests.js";
import { isBatchOpen, loadSessions } from "../services/classroom.js";

// The participant's own quests after enrolling: pre-assessment and batch
// choice. Everything is checked here against the stored participant record,
// never against what the browser claims. The answer key lives in
// constants/assessment.js and is never sent to the client.
const router = Router();

router.use(requireAuth, requireParticipant);

const ASSESSMENT_ID = "pre";
const resultRef = (participantId) =>
  db.collection(COLLECTIONS.ASSESSMENT_RESULTS).doc(`${participantId}_${ASSESSMENT_ID}`);

const QUESTIONS_BY_ID = new Map(ASSESSMENT_QUESTIONS.map((question) => [question.id, question]));
const SCORED = ASSESSMENT_QUESTIONS.filter((question) => question.type === "single");

const notEnrolled = (res) =>
  res.status(403).json({ error: "You can start this once you are enrolled." });

// Returns the cleaned answers, or { error }.
const cleanAnswers = (raw) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "answers must be an object." };
  }

  const answers = {};

  for (const [id, value] of Object.entries(raw)) {
    const question = QUESTIONS_BY_ID.get(id);

    if (!question) return { error: `Unknown question "${id}".` };

    if (value === null || value === undefined || value === "") continue;

    if (question.type === "single") {
      if (typeof value !== "string" || !question.options.includes(value)) {
        return { error: `"${value}" is not an option for ${id}.` };
      }

      answers[id] = value;
    } else {
      const text = String(value).trim();

      if (text.length > MAX_TEXT_ANSWER_LENGTH) {
        return { error: `The answer to ${id} is too long (at most ${MAX_TEXT_ANSWER_LENGTH} characters).` };
      }

      if (text) answers[id] = text;
    }
  }

  return { answers };
};

// The participant's saved progress, so a reload or a later visit picks up
// where they left off. Never includes the score.
router.get("/assessment", async (req, res) => {
  try {
    const snap = await resultRef(req.participant.id).get();

    if (!snap.exists) {
      return res.status(200).json({ status: "Not started", answers: {} });
    }

    const data = snap.data();

    return res.status(200).json({
      status: data.status,
      answers: data.answers || {},
      completed: data.status === PRE_ASSESSMENT_COMPLETED,
    });
  } catch (err) {
    console.error("Load assessment failed:", err);
    return res.status(500).json({ error: "Failed to load the assessment." });
  }
});

// Save progress (submit: false) or finish (submit: true). Finishing needs every
// question answered, scores the single-choice ones, stores the result where
// only staff can read it, and marks the participant's pre-assessment complete.
router.post("/assessment", async (req, res) => {
  if (!isEnrolled(req.participant)) return notEnrolled(res);

  const { answers: rawAnswers, submit } = req.body || {};
  const cleaned = cleanAnswers(rawAnswers);

  if (cleaned.error) return res.status(400).json({ error: cleaned.error });

  const { answers } = cleaned;

  if (submit) {
    const missing = ASSESSMENT_QUESTIONS.filter(
      (question) => question.required && !answers[question.id]
    ).map((question) => question.id.replace("q", ""));

    if (missing.length > 0) {
      return res.status(400).json({
        error: `Please answer every question. Still missing: ${missing.join(", ")}.`,
        missing,
      });
    }
  }

  const ref = resultRef(req.participant.id);
  const participantRef = db.collection(COLLECTIONS.PARTICIPANTS).doc(req.participant.id);

  try {
    const outcome = await db.runTransaction(async (transaction) => {
      const [resultSnap, participantSnap] = await Promise.all([
        transaction.get(ref),
        transaction.get(participantRef),
      ]);

      const existing = resultSnap.exists ? resultSnap.data() : null;

      if (existing?.status === PRE_ASSESSMENT_COMPLETED) return { status: "already_completed" };

      // Re-read, not the middleware's copy: enrollment may have changed.
      if (!participantSnap.exists || !isEnrolled(participantSnap.data())) {
        return { status: "not_enrolled" };
      }

      const participant = participantSnap.data();
      const now = FieldValue.serverTimestamp();

      if (!submit) {
        transaction.set(
          ref,
          {
            participant_id: req.participant.id,
            participant_code: participant.participant_code || "",
            cohort_id: participant.cohort_id || "",
            assessment: ASSESSMENT_ID,
            status: "In progress",
            answers,
            started_at: existing?.started_at || now,
            updated_at: now,
          },
          { merge: false }
        );

        return { status: "saved" };
      }

      const correct = {};
      let correctCount = 0;

      SCORED.forEach((question) => {
        const isCorrect = answers[question.id] === ANSWER_KEY[question.id];

        correct[question.id] = isCorrect;
        if (isCorrect) correctCount += 1;
      });

      const scorePercent = Math.round((correctCount / SCORED.length) * 1000) / 10;

      transaction.set(ref, {
        participant_id: req.participant.id,
        participant_code: participant.participant_code || "",
        cohort_id: participant.cohort_id || "",
        assessment: ASSESSMENT_ID,
        status: PRE_ASSESSMENT_COMPLETED,
        answers,
        correct,
        correct_count: correctCount,
        scored_count: SCORED.length,
        score_percent: scorePercent,
        started_at: existing?.started_at || now,
        completed_at: now,
        updated_at: now,
      });

      const unlocked = isClassroomUnlocked({
        batchId: participant.batch_id,
        preAssessmentStatus: PRE_ASSESSMENT_COMPLETED,
      });

      // Only the status and the unlock go on the participant record; the score
      // stays in assessment_results, readable by programme staff only.
      transaction.update(participantRef, {
        pre_assessment_status: PRE_ASSESSMENT_COMPLETED,
        pre_assessment_completed_at: now,
        ...(unlocked && !participant.classroom_unlocked
          ? { classroom_unlocked: true, classroom_unlocked_at: now }
          : {}),
        updated_at: now,
      });

      return { status: "completed", classroomUnlocked: unlocked };
    });

    if (outcome.status === "already_completed") {
      return res.status(409).json({ error: "You have already completed the assessment." });
    }

    if (outcome.status === "not_enrolled") return notEnrolled(res);

    return res.status(200).json({ success: true, ...outcome });
  } catch (err) {
    console.error("Save assessment failed:", err);
    return res.status(500).json({ error: "Failed to save the assessment." });
  }
});

// Take a seat in a batch: only an enrolled participant, only an approved batch
// of their own cohort, only while it has room, and only once.
router.post("/batch", async (req, res) => {
  if (!isEnrolled(req.participant)) return notEnrolled(res);

  const { batchId } = req.body || {};

  if (!batchId || typeof batchId !== "string") {
    return res.status(400).json({ error: "batchId is required." });
  }

  const participantRef = db.collection(COLLECTIONS.PARTICIPANTS).doc(req.participant.id);
  const batchRef = db.collection(COLLECTIONS.BATCHES).doc(batchId);

  try {
    const outcome = await db.runTransaction(async (transaction) => {
      const [participantSnap, batchSnap] = await Promise.all([
        transaction.get(participantRef),
        transaction.get(batchRef),
      ]);

      if (!participantSnap.exists || !isEnrolled(participantSnap.data())) {
        return { status: "not_enrolled" };
      }

      const participant = participantSnap.data();

      if (participant.batch_id) return { status: "already_chosen", name: participant.batch_name };

      if (!batchSnap.exists) return { status: "not_found" };

      const batch = batchSnap.data();

      if (
        batch.cohort_id !== participant.cohort_id ||
        batch.approval_status !== "Approved" ||
        batch.is_deleted === true
      ) {
        return { status: "not_available" };
      }

      const taken = Number(batch.enrolled_count) || 0;
      const capacity = Number(batch.capacity) || 0;

      if (taken >= capacity) return { status: "full" };

      const now = FieldValue.serverTimestamp();
      const unlocked = isClassroomUnlocked({
        batchId,
        preAssessmentStatus: participant.pre_assessment_status,
      });

      transaction.update(batchRef, { enrolled_count: taken + 1, updated_at: now });
      transaction.update(participantRef, {
        batch_id: batchId,
        batch_name: batch.name || "",
        batch_selected_at: now,
        batch_selected_by: req.authUser.impersonated ? "admin on behalf" : "participant",
        ...(unlocked ? { classroom_unlocked: true, classroom_unlocked_at: now } : {}),
        updated_at: now,
      });

      return { status: "chosen", name: batch.name || "", classroomUnlocked: unlocked };
    });

    const failures = {
      not_enrolled: [403, "You can start this once you are enrolled."],
      already_chosen: [409, "You have already chosen a batch."],
      not_found: [404, "That batch does not exist."],
      not_available: [403, "That batch is not available to you."],
      full: [409, "Sorry, that batch is now full. Please choose another."],
    };

    if (failures[outcome.status]) {
      const [code, error] = failures[outcome.status];

      return res.status(code).json({ error });
    }

    return res.status(200).json({ success: true, ...outcome });
  } catch (err) {
    console.error("Choose batch failed:", err);
    return res.status(500).json({ error: "Failed to choose the batch." });
  }
});

// The participant's classroom: their batch, its Facilitators and the 10
// sessions. A session's content (description, details, links) is sent only
// once the batch has opened it; a locked session shows just its title.
router.get("/classroom", async (req, res) => {
  const participant = req.participant;

  if (!isEnrolled(participant)) return notEnrolled(res);

  if (participant.classroom_unlocked !== true || !participant.batch_id) {
    return res.status(403).json({ error: "The classroom opens once you have chosen a batch and finished the pre-assessment." });
  }

  try {
    const batchSnap = await db.collection(COLLECTIONS.BATCHES).doc(participant.batch_id).get();

    if (!batchSnap.exists) return res.status(404).json({ error: "Your batch could not be found." });

    const batch = batchSnap.data();
    const cohortSnap = await db.collection(COLLECTIONS.COHORTS).doc(batch.cohort_id || "-").get();

    if (batch.cohort_id !== participant.cohort_id || !isBatchOpen(batch, cohortSnap.exists ? cohortSnap.data() : null)) {
      return res.status(403).json({ error: "Your batch is not open yet." });
    }

    const opened = Number(batch.sessions_unlocked) || 0;
    const sessions = (await loadSessions(batch.cohort_id)).map((session) =>
      session.number <= opened
        ? { ...session, unlocked: true }
        : { number: session.number, title: session.title, unlocked: false }
    );

    return res.status(200).json({
      batch: {
        name: batch.name || "",
        start_date: batch.start_date || "",
        session_days: batch.session_days || "",
        start_time: batch.start_time || "",
        end_time: batch.end_time || "",
        venue: batch.venue || "",
        facilitator_name: batch.facilitator_name || "",
        co_facilitator_name: batch.co_facilitator_name || "",
        sessions_unlocked: opened,
      },
      sessions,
    });
  } catch (err) {
    console.error("Failed to load the classroom:", err);
    return res.status(500).json({ error: "Failed to load the classroom." });
  }
});

export default router;
