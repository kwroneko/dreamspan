/** Shared by the planner and the cost estimate. Counts include the message that reaches the threshold. */
export const leafThresholds = (target: number, maximum: number, chunk: number, triggerFraction?: number) => {
  // A full-band chunk (Automatic) needs the entire gap above the kept target.
  // Crossing it by one reply is still one ordinary summary. Only switch to
  // older-history sizing when there's at least a second chunk to summarize.
  if (triggerFraction === undefined && chunk === maximum - target)
    return { start: maximum, backlog: 2 * chunk, fullBand: true }
  // Preserve the early start for smaller chunks and the workshop's own trigger.
  return {
    start: Math.floor(target + (maximum - target) * (triggerFraction ?? 0.5)) + 1,
    backlog: chunk + 1,
    fullBand: false
  }
}
