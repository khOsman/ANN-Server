// The classroom: 10 sessions per cohort (the same topics for the Morning and
// Evening batch), each batch opening them one at a time, in order.

export const SESSION_COUNT = 10;

export const SEATS = {
  FACILITATOR: "facilitator",
  CO_FACILITATOR: "co_facilitator",
};

// Where each seat is stored on the batch document.
export const SEAT_FIELDS = {
  [SEATS.FACILITATOR]: { id: "facilitator_id", name: "facilitator_name" },
  [SEATS.CO_FACILITATOR]: { id: "co_facilitator_id", name: "co_facilitator_name" },
};

export const SEAT_LABELS = {
  [SEATS.FACILITATOR]: "Facilitator",
  [SEATS.CO_FACILITATOR]: "Co-Facilitator",
};

export const LIMITS = {
  TITLE: 120,
  DESCRIPTION: 2000,
  DETAILS: 5000,
  MATERIALS: 10,
  MATERIAL_LABEL: 100,
  MATERIAL_URL: 500,
};

export const sessionDocId = (cohortId, number) => `${cohortId}_${number}`;

export const isValidSessionNumber = (value) =>
  Number.isInteger(value) && value >= 1 && value <= SESSION_COUNT;

const text = (value) => (typeof value === "string" ? value.trim() : "");

// Links are only ever http(s): a `javascript:` or `data:` address must never
// reach a page as a clickable link.
const cleanUrl = (raw) => {
  const value = text(raw);

  if (!value || value.length > LIMITS.MATERIAL_URL) return null;

  try {
    const url = new URL(value);

    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
};

// Validates the body of a session edit. Returns { value } or { error }.
export const cleanSessionInput = (body) => {
  const title = text(body?.title);
  const description = text(body?.description);
  const details = text(body?.details);

  if (title.length > LIMITS.TITLE) {
    return { error: `The title can be at most ${LIMITS.TITLE} characters.` };
  }

  if (description.length > LIMITS.DESCRIPTION) {
    return { error: `The description can be at most ${LIMITS.DESCRIPTION} characters.` };
  }

  if (details.length > LIMITS.DETAILS) {
    return { error: `The details can be at most ${LIMITS.DETAILS} characters.` };
  }

  const rawMaterials = body?.materials ?? [];

  if (!Array.isArray(rawMaterials) || rawMaterials.length > LIMITS.MATERIALS) {
    return { error: `A session can have at most ${LIMITS.MATERIALS} material links.` };
  }

  const materials = [];

  for (const item of rawMaterials) {
    const label = text(item?.label);
    const url = cleanUrl(item?.url);

    if (!label || label.length > LIMITS.MATERIAL_LABEL) {
      return { error: `Each material needs a label of up to ${LIMITS.MATERIAL_LABEL} characters.` };
    }

    if (!url) {
      return { error: `"${label}" needs a valid web link starting with http:// or https://.` };
    }

    materials.push({ label, url });
  }

  return { value: { title, description, details, materials } };
};
