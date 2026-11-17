import type { UserConfig } from "@commitlint/types";

const config: UserConfig = {
  extends: ["@commitlint/config-conventional"],
  rules: {
    "scope-enum": [
      2,
      "always",
      [
        "contracts",
        "web",
        "api",
        "indexer",
        "demo-sources",
        "shared",
        "docs",
        "repo",
      ],
    ],
    "scope-empty": [2, "never"],
    "header-max-length": [2, "always", 72],
  },
};

export default config;
