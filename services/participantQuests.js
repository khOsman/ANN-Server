// The two quests a participant completes after enrolling, and the Classroom
// they unlock. Classroom opens only when BOTH are done: a batch is chosen and
// the pre-assessment is completed.

export const ENROLLED = "Enrolled";
export const PRE_ASSESSMENT_COMPLETED = "Completed";

export const isEnrolled = (participant) => participant?.enrollment_status === ENROLLED;

export const isClassroomUnlocked = ({ batchId, preAssessmentStatus }) =>
  Boolean(batchId) && preAssessmentStatus === PRE_ASSESSMENT_COMPLETED;
