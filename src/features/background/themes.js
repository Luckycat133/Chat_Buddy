import { SCENIC_THEMES } from "./themes/scenic.js";
import { ARTISTIC_THEMES } from "./themes/artistic.js";
import { POPCULTURE_THEMES } from "./themes/popCulture.js";
export { BACKGROUND_THEMES_ANIMATED, DEFAULT_BACKGROUND } from "./themes/animated.js";

export const BACKGROUND_THEMES = {
  ...SCENIC_THEMES,
  ...ARTISTIC_THEMES,
  ...POPCULTURE_THEMES,
};
