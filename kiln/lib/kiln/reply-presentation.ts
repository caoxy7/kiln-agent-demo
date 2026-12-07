const displayInterval = 32;
const graphemes = new Intl.Segmenter();

export function createReplyPresentation(show: (visible: string) => void) {
  let visible = "";
  let pending = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onDrained: (() => void) | undefined;

  function schedule() {
    if (!pending) {
      clearTimeout(timer);
      timer = undefined;
      const drained = onDrained;
      onDrained = undefined;
      drained?.();
      return;
    }
    timer ??= setTimeout(reveal, displayInterval);
  }

  function reveal() {
    timer = undefined;
    const segments = Array.from(graphemes.segment(pending));
    const count = Math.max(6, Math.ceil(segments.length / 30));
    const end = segments[count]?.index ?? pending.length;
    visible += pending.slice(0, end);
    pending = pending.slice(end);
    show(visible);
    schedule();
  }

  return {
    append(delta: string) {
      pending += delta;
      if (!visible) pending = pending.trimStart();
      schedule();
    },
    finish(reply: string, commit: () => void) {
      if (!reply.startsWith(visible)) visible = "";
      pending = reply.slice(visible.length);
      onDrained = commit;
      schedule();
    },
    reset() {
      clearTimeout(timer);
      timer = undefined;
      pending = "";
      visible = "";
      onDrained = undefined;
    },
  };
}
