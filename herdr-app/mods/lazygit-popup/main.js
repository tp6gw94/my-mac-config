import { View, div } from "gpui-kit";
import { run, focused, closeOverlay, props, home } from "herdr";

const MATERIALIZE = "import ctypes, os, sys; ctypes.CDLL(None).setiopolicy_np(3, 0, 2); os.execvp(sys.argv[1], sys.argv[1:])";

export default class Launcher extends View {
  init() {
    const folder = focused()?.cwd || home();
    closeOverlay(props().overlay);
    run("tab.new", {
      name: "Lazygit",
      folder,
      argv: ["/usr/bin/python3", "-I", "-c", MATERIALIZE, "zsh", "-lc", "exec lazygit"],
    });
  }

  render() {
    return div();
  }
}
