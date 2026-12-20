/**
 * Limits on what a stack keeps, shared by the forms (so they stop you typing past them) and the
 * server (which checks them). No server code here, so client components can import it.
 */

/** The longest tag. */
export const TAG_MAX_LENGTH = 40;
/** The most tags one stack keeps. */
export const TAGS_PER_STACK = 12;
/** The longest box or binder name, everywhere a place can be typed (adding, moving, bulk edit, import). */
export const PLACE_MAX_LENGTH = 120;
