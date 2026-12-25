/** Something the person or agent asking can act on. Shown to them as it is. */
export class UserError extends Error {}

/** The launch may have reached tmux. Keep the run until its fate is known. */
export class LaunchUncertain extends UserError {}
