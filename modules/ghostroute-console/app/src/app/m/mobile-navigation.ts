// Shared by the React shell and the stand-alone, script-free Health page.
export const mobileDock = [
  ["Home", "/m", "M3 10 12 3l9 7v9a2 2 0 0 1-2 2h-4v-7H9v7H5a2 2 0 0 1-2-2Z"],
  ["Flows", "/m/traffic", "M3 8h17l-4-4M21 16H4l4 4"],
  ["Clients", "/m/clients", "M10 17H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v1M6 20h4M8 17v3M15 10h5a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z"],
  ["Channels", "/m/channels", "M12 3.5 22 9l-10 5.5L2 9ZM2 14l10 5.5L22 14"],
  ["Health", "/m/health", "M2 12h5l3-9 4 18 3-9h5"],
] as const;

export const mobileMore = [
  ["Live", "/m/live"],
  ["DNS", "/m/dns"],
  ["Apps", "/m/apps"],
  ["Catalog", "/m/catalog"],
  ["Settings", "/m/settings"],
] as const;
