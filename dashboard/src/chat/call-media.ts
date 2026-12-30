/** Relax rejected preferences in order, then ask for the device with no constraints. */
export async function acquireMedia(
  kind: 'audio' | 'video',
  preferences: MediaTrackConstraints[],
  current: () => boolean,
  retryMs = 0,
): Promise<MediaStream> {
  for (const constraints of preferences) {
    try {
      return await navigator.mediaDevices.getUserMedia({ [kind]: constraints });
    } catch (err) {
      const e = err as Error;
      const rejected = ['OverconstrainedError', 'NotFoundError', 'TypeError'].includes(e?.name)
        || /invalid constraint/i.test(e?.message);
      if (!current() || !rejected) throw err;
    }
  }

  // On refresh, Continuity Camera may still be releasing the previous session.
  const bare = { [kind]: true };
  try {
    return await navigator.mediaDevices.getUserMedia(bare);
  } catch (err) {
    const transient = ['OverconstrainedError', 'NotReadableError', 'AbortError'].includes((err as Error)?.name);
    if (!retryMs || !current() || !transient) throw err;
    await new Promise(resolve => setTimeout(resolve, retryMs));
    if (!current()) throw err;
    return navigator.mediaDevices.getUserMedia(bare);
  }
}
