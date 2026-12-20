import pobConfig from "@pob/eslint-config";

export default [
  ...pobConfig.configs.node,
  ...pobConfig.configs.vscodeExtension,
  ...pobConfig.configs.toolsProject,
];
