import { FieldValue } from "firebase-admin/firestore";
import { db } from "../firebaseAdmin.js";
import { COLLECTIONS } from "../constants/collections.js";
import {
  SEAT_FIELDS,
  SEAT_LABELS,
  SESSION_COUNT,
  sessionDocId,
} from "../constants/classroom.js";

const COHORT_ACTIVE = "Active";

const batchRef = (batchId) => db.collection(COLLECTIONS.BATCHES).doc(batchId);
const cohortRef = (cohortId) => db.collection(COLLECTIONS.COHORTS).doc(cohortId);
export const sessionRef = (cohortId, number) =>
  db.collection(COLLECTIONS.CLASS_SESSIONS).doc(sessionDocId(cohortId, number));

const blankSession = (number) => ({
  number,
  title: "",
  description: "",
  details: "",
  materials: [],
});

// All 10 sessions of a cohort, in order. A session nobody has written yet comes
// back blank, so callers always get exactly SESSION_COUNT entries.
export const loadSessions = async (cohortId) => {
  const numbers = Array.from({ length: SESSION_COUNT }, (_, index) => index + 1);
  const snaps = await db.getAll(...numbers.map((number) => sessionRef(cohortId, number)));

  return snaps.map((snap, index) => {
    if (!snap.exists) return blankSession(numbers[index]);

    const data = snap.data();

    return {
      number: numbers[index],
      title: data.title || "",
      description: data.description || "",
      details: data.details || "",
      materials: Array.isArray(data.materials) ? data.materials : [],
    };
  });
};

// A batch is open for classroom work once it is approved, not deleted, and its
// cohort is Active.
export const isBatchOpen = (batch, cohort) =>
  Boolean(batch) &&
  batch.approval_status === "Approved" &&
  batch.is_deleted !== true &&
  cohort?.status === COHORT_ACTIVE;

export const seatOf = (batch, championId) => {
  for (const [seat, fields] of Object.entries(SEAT_FIELDS)) {
    if (batch?.[fields.id] && batch[fields.id] === championId) return seat;
  }

  return null;
};

// One line a roster / detail page needs about a batch.
export const batchSummary = (id, batch, championId = "") => ({
  id,
  name: batch.name || "",
  cohort_id: batch.cohort_id || "",
  cohort_code: batch.cohort_code || "",
  cohort_name: batch.cohort_name || "",
  start_date: batch.start_date || "",
  session_days: batch.session_days || "",
  start_time: batch.start_time || "",
  end_time: batch.end_time || "",
  venue: batch.venue || "",
  capacity: Number(batch.capacity) || 0,
  enrolled_count: Number(batch.enrolled_count) || 0,
  sessions_unlocked: Number(batch.sessions_unlocked) || 0,
  facilitator_id: batch.facilitator_id || "",
  facilitator_name: batch.facilitator_name || "",
  co_facilitator_id: batch.co_facilitator_id || "",
  co_facilitator_name: batch.co_facilitator_name || "",
  my_seat: championId ? seatOf(batch, championId) : null,
});

const readBatchAndCohort = async (transaction, batchId) => {
  const batchSnap = await transaction.get(batchRef(batchId));

  if (!batchSnap.exists) return { status: "batch_not_found" };

  const batch = batchSnap.data();
  const cohortSnap = await transaction.get(cohortRef(batch.cohort_id || "-"));

  if (!isBatchOpen(batch, cohortSnap.exists ? cohortSnap.data() : null)) {
    return { status: "batch_not_open" };
  }

  return { batch, ref: batchSnap.ref };
};

// Puts a champion in one seat of a batch. Race-safe: the seat is checked and
// taken inside one transaction, so two people reaching for it at once cannot
// both get it.
export const takeSeat = async ({ batchId, seat, champion, assignedBy }) => {
  const fields = SEAT_FIELDS[seat];

  return db.runTransaction(async (transaction) => {
    const found = await readBatchAndCohort(transaction, batchId);

    if (found.status) return found;

    const { batch, ref } = found;

    if (batch[fields.id]) {
      return batch[fields.id] === champion.id ? { status: "already_here" } : { status: "seat_taken" };
    }

    if (seatOf(batch, champion.id)) return { status: "already_in_batch" };

    transaction.update(ref, {
      [fields.id]: champion.id,
      [fields.name]: champion.name || "",
      [`${seat}_assigned_by`]: assignedBy,
      [`${seat}_assigned_at`]: FieldValue.serverTimestamp(),
      updated_at: FieldValue.serverTimestamp(),
    });

    return { status: "assigned", seat, name: champion.name || "", batchName: batch.name || "" };
  });
};

// Empties a seat. `onlyChampionId` makes sure a champion can only leave a seat
// that is really theirs.
export const freeSeat = async ({ batchId, seat, onlyChampionId = "" }) => {
  const fields = SEAT_FIELDS[seat];

  return db.runTransaction(async (transaction) => {
    const batchSnap = await transaction.get(batchRef(batchId));

    if (!batchSnap.exists) return { status: "batch_not_found" };

    const batch = batchSnap.data();

    if (!batch[fields.id]) return { status: "seat_empty" };

    if (onlyChampionId && batch[fields.id] !== onlyChampionId) return { status: "not_your_seat" };

    transaction.update(batchSnap.ref, {
      [fields.id]: "",
      [fields.name]: "",
      [`${seat}_assigned_by`]: "",
      updated_at: FieldValue.serverTimestamp(),
    });

    return { status: "removed", seat };
  });
};

// Opens the next session of a batch, or (staff only) closes the latest one
// again. Sessions only ever move one step at a time, so they unlock in order.
// A session can be opened only once it has a title: an empty one has nothing
// to show participants.
export const stepSessions = async ({ batchId, action, openedBy, onlyChampionId = "" }) =>
  db.runTransaction(async (transaction) => {
    const found = await readBatchAndCohort(transaction, batchId);

    if (found.status) return found;

    const { batch, ref } = found;

    if (onlyChampionId && !seatOf(batch, onlyChampionId)) return { status: "not_assigned" };

    const current = Number(batch.sessions_unlocked) || 0;

    if (action === "open") {
      if (current >= SESSION_COUNT) return { status: "all_open" };

      const next = current + 1;
      const sessionSnap = await transaction.get(sessionRef(batch.cohort_id, next));

      if (!sessionSnap.exists || !String(sessionSnap.data().title || "").trim()) {
        return { status: "no_content", number: next };
      }

      transaction.update(ref, {
        sessions_unlocked: next,
        sessions_unlocked_by: openedBy,
        sessions_unlocked_at: FieldValue.serverTimestamp(),
        updated_at: FieldValue.serverTimestamp(),
      });

      return { status: "opened", sessionsUnlocked: next };
    }

    if (current <= 0) return { status: "none_open" };

    transaction.update(ref, {
      sessions_unlocked: current - 1,
      sessions_unlocked_by: openedBy,
      sessions_unlocked_at: FieldValue.serverTimestamp(),
      updated_at: FieldValue.serverTimestamp(),
    });

    return { status: "closed", sessionsUnlocked: current - 1 };
  });

// status -> [HTTP code, message]; "assigned"/"removed"/... are successes.
export const OUTCOME_ERRORS = {
  batch_not_found: [404, "That batch does not exist."],
  batch_not_open: [400, "That batch is not open: it must be approved, in an Active cohort."],
  seat_taken: [409, "That seat has already been taken."],
  already_in_batch: [409, "You already hold the other seat in this batch."],
  seat_empty: [409, "That seat is already empty."],
  not_your_seat: [403, "That seat is not yours to leave."],
  not_assigned: [403, "You are not assigned to this batch."],
  all_open: [409, `All ${SESSION_COUNT} sessions are already open.`],
  none_open: [409, "No session is open yet."],
};

export const sendOutcome = (res, outcome, extraErrors = {}) => {
  if (outcome.status === "no_content") {
    return res.status(409).json({
      error: `Session ${outcome.number} has no title yet. Add its content before opening it.`,
    });
  }

  const failure = { ...OUTCOME_ERRORS, ...extraErrors }[outcome.status];

  if (failure) return res.status(failure[0]).json({ error: failure[1] });

  return res.status(200).json({ success: true, ...outcome });
};

export { SEAT_LABELS };
