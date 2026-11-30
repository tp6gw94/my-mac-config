import { View, div } from "gpui-kit";
import { checking, focused, nextCommand, panes, run, spaces } from "herdr";

const mod = "terminal-float-toggle";
const spaceById = (id) => spaces().find((space) => space.id === id);
const paneFor = (terminal) => panes().find((pane) => pane.terminal === terminal);
const anchorName = (terminal) => `Floating: ${terminal}`;

function findAnchor(space, terminal) {
  const tab = spaceById(space)?.tabs.find((tab) => tab.name === anchorName(terminal) && tab.panes === 1);
  return tab && panes().some((pane) => pane.tab === tab.id && pane.mod === mod) ? tab : null;
}

function removeAnchor(space, terminal) {
  const anchor = findAnchor(space, terminal);
  if (anchor && spaceById(space).tabs.length > 1) run("tab.close", { id: anchor.id });
}

async function waitFor(cx, read, timeout = 21_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = read();
    if (value || Date.now() >= deadline) return value;
    await cx.sleep(80);
  }
}

async function floatTerminal(cx, terminal, space) {
  const { tabs } = spaceById(space);
  const needsAnchor = tabs.length === 1 && tabs[0].panes === 1;
  if (needsAnchor) {
    run("tab.new", { space, name: anchorName(terminal), mod, props: { anchor: true }, focus: false });
    if (!await waitFor(cx, () => findAnchor(space, terminal), 2_000)) return;
  }

  run("terminal.park", { terminal });
  if (await waitFor(cx, () => !paneFor(terminal))) {
    run("terminal.peek", { terminal });
  } else if (needsAnchor) {
    removeAnchor(space, terminal);
  }
}

async function dockTerminal(cx, terminal, space) {
  run("terminal.keep", { terminal, place: "tab" });
  if (!await waitFor(cx, () => paneFor(terminal))) return;

  const current = focused();
  if (current?.terminal === terminal && !current.pane) run("overlay.close");
  removeAnchor(space, terminal);
}

export default class TerminalFloatToggle extends View {
  init(props, cx) {
    if (checking() || props?.anchor) return;
    cx.spawn(async (cx) => {
      for (;;) {
        if (await nextCommand() !== "toggle") continue;
        const current = focused();
        if (!current?.terminal || current.shown) continue;

        const { terminal, pane, space } = current;
        if (pane) await floatTerminal(cx, terminal, space);
        else await dockTerminal(cx, terminal, space);
      }
    });
  }

  render() {
    return div();
  }
}
