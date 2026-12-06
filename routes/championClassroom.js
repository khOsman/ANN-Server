import { Router } from "express";
import { db } from "../firebaseAdmin.js";
import { COLLECTIONS } from "../constants/collections.js";
import { requireAuth, requireActiveChampion } from "../middleware/auth.js";
import { CHAMPION_ROLES, getChampionRoles } from "../constants/champions.js";
import { SEATS } from "../constants/classroom.js";
import {
  batchSummary,
  freeSeat,
  isBatchOpen,
  loadSessions,
  seatOf,
  sendOutcome,
  stepSessions,
  takeSeat,
} from "../services/classroom.js";

// A Facilitator's / Co-Facilitator's classroom: the roster of open batches they
// can take a seat in, the batches they hold, and each batch's sessions. The
// batches are not readable by champions from the browser, so it all comes
// through here.
const router = Router();

router.use(requireAuth, requireActiveChampion, (req, res, next) => {
  const roles = getChampionRoles(req.champion);

  if (!roles.includes(CHAMPION_ROLES.FACILITATOR) && !roles.includes(CHAMPION_ROLES.CO_FACILITATOR)) {
    return res.status(403).json({ error: "The classroom is for Facilitators and Co-Facilitators." });
  }

  req.championRoles = roles;

  return next();
});

// Which seat a champion may take: Facilitators the Facilitator seat,
// Co-Facilitators the Co-Facilitator seat. Someone with both roles picks one.
const seatsFor = (roles) => {
  const seats = [];

  if (roles.includes(CHAMPION_ROLES.FACILITATOR)) seats.push(SEATS.FACILITATOR);
  if (roles.includes(CHAMPION_ROLES.CO_FACILITATOR)) seats.push(SEATS.CO_FACILITATOR);

  return seats;
};

// Approved batches of Active cohorts: the roster.
router.get("/batches", async (req, res) => {
  try {
    const [batchSnap, cohortSnap] = await Promise.all([
      db.collection(COLLECTIONS.BATCHES).where("approval_status", "==", "Approved").get(),
      db.collection(COLLECTIONS.COHORTS).where("status", "==", "Active").get(),
    ]);

    const cohorts = new Map(cohortSnap.docs.map((doc) => [doc.id, doc.data()]));

    const batches = batchSnap.docs
      .filter((doc) => isBatchOpen(doc.data(), cohorts.get(doc.data().cohort_id)))
      .map((doc) => batchSummary(doc.id, doc.data(), req.champion.id))
      .sort(
        (a, b) =>
          a.cohort_code.localeCompare(b.cohort_code) || a.start_date.localeCompare(b.start_date) || a.name.localeCompare(b.name)
      );

    return res.status(200).json({ batches, seats: seatsFor(req.championRoles) });
  } catch (err) {
    console.error("Failed to load the classroom roster:", err);
    return res.status(500).json({ error: "Failed to load the batches." });
  }
});

router.post("/batches/:batchId/join", async (req, res) => {
  const allowed = seatsFor(req.championRoles);
  let seat = req.body?.seat;

  if (seat !== undefined && !allowed.includes(seat)) {
    return res.status(403).json({ error: "Your role does not allow that seat." });
  }

  try {
    if (seat === undefined) {
      if (allowed.length === 1) {
        [seat] = allowed;
      } else {
        // Both roles: take the Facilitator seat if it is free, else Co-Facilitator.
        const snap = await db.collection(COLLECTIONS.BATCHES).doc(req.params.batchId).get();

        if (!snap.exists) return sendOutcome(res, { status: "batch_not_found" });

        seat = snap.data().facilitator_id ? SEATS.CO_FACILITATOR : SEATS.FACILITATOR;
      }
    }

    const outcome = await takeSeat({
      batchId: req.params.batchId,
      seat,
      champion: { id: req.champion.id, name: req.champion.name },
      assignedBy: `self: ${req.champion.email || req.champion.id}`,
    });

    return sendOutcome(res, outcome);
  } catch (err) {
    console.error("Failed to take a seat:", err);
    return res.status(500).json({ error: "Failed to join the batch." });
  }
});

router.post("/batches/:batchId/leave", async (req, res) => {
  try {
    const snap = await db.collection(COLLECTIONS.BATCHES).doc(req.params.batchId).get();

    if (!snap.exists) return sendOutcome(res, { status: "batch_not_found" });

    const seat = seatOf(snap.data(), req.champion.id);

    if (!seat) return sendOutcome(res, { status: "not_your_seat" });

    const outcome = await freeSeat({
      batchId: req.params.batchId,
      seat,
      onlyChampionId: req.champion.id,
    });

    return sendOutcome(res, outcome);
  } catch (err) {
    console.error("Failed to leave a batch:", err);
    return res.status(500).json({ error: "Failed to leave the batch." });
  }
});

// A batch the champion holds, with every session's content.
router.get("/batches/:batchId", async (req, res) => {
  try {
    const snap = await db.collection(COLLECTIONS.BATCHES).doc(req.params.batchId).get();

    if (!snap.exists) return sendOutcome(res, { status: "batch_not_found" });

    const batch = snap.data();

    if (!seatOf(batch, req.champion.id)) return sendOutcome(res, { status: "not_assigned" });

    const sessions = await loadSessions(batch.cohort_id);

    return res.status(200).json({
      batch: batchSummary(snap.id, batch, req.champion.id),
      sessions,
    });
  } catch (err) {
    console.error("Failed to load the batch:", err);
    return res.status(500).json({ error: "Failed to load the batch." });
  }
});

// The assigned Facilitator / Co-Facilitator opens the next session once the
// class is done. Only staff can close one again.
router.post("/batches/:batchId/sessions", async (req, res) => {
  if (req.body?.action !== "open") {
    return res.status(400).json({ error: 'action must be "open".' });
  }

  try {
    const outcome = await stepSessions({
      batchId: req.params.batchId,
      action: "open",
      openedBy: `champion: ${req.champion.email || req.champion.id}`,
      onlyChampionId: req.champion.id,
    });

    return sendOutcome(res, outcome);
  } catch (err) {
    console.error("Failed to open a session:", err);
    return res.status(500).json({ error: "Failed to open the session." });
  }
});

export default router;
