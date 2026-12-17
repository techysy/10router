import base from "./vitest.config.js";
export default {
  ...base,
  test: {
    ...base.test,
    server: { deps: { inline: true } },
  },
};
