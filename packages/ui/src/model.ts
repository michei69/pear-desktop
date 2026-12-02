// The settings model lives in the SDK so the page runtime can build it without
// importing the Preact settings app. Re-exported here for the UI's imports.

export { bridgeModel, HostState, setMessage, settingsModel } from "@pear/sdk/settings-model";
export type { SettingsModel, SiteFlags } from "@pear/sdk/settings-model";
