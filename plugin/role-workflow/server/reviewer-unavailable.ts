/**
 * The plan reviewer cannot be used: its model or read-only mode is gone, its conversation could not be created, or it
 * was archived (design-stage3 B-4). The message is the same sentence the plain Error carried, so a caller that does not
 * look at the class behaves exactly as before.
 */
export class ReviewerUnavailable extends Error {}
