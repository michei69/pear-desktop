// What the dialog's body shows: a section, or the search results.

import { CORE_SECTIONS, type CoreSection } from "@pear/sdk/core-config";
import type { ComponentChildren } from "preact";
import { useMemo } from "preact/hooks";
import type { PluginInfo } from "@pear/sdk/protocol";
import { useText } from "../strings.ts";
import { About } from "./about.tsx";
import { BlockView, CoreCards, coreGroups, PluginCard } from "./cards.tsx";
import { type Group, fieldMatches, groupFields, matches } from "./groups.ts";
import { groupPluginsByCategory, pluginCategoryLabel } from "./plugin-categories.ts";
import { type Section, coreSectionLabel } from "./sections.ts";
import type { Dialog } from "./state.ts";

function PluginsSection({ dialog }: { dialog: Dialog }) {
  const text = useText();
  const grouped = useMemo(() => groupPluginsByCategory(dialog.plugins), [dialog.plugins]);
  return (
    <>
      {grouped.map((group) => (
        <div key={group.id} class="group">
          <div class="group-title">{text(pluginCategoryLabel(group.id))}</div>
          {group.plugins.map((plugin) => (
            <PluginCard key={plugin.id} dialog={dialog} plugin={plugin} />
          ))}
        </div>
      ))}
    </>
  );
}

export function SectionBody({ dialog, section, enabled }: { dialog: Dialog; section: Section; enabled: string[] }) {
  switch (section.id) {
    case "plugins":
      return <PluginsSection dialog={dialog} />;
    case "about": {
      // About owns its cards; the update options are drawn under its actions.
      const blocks = section.blocks.map((block, index) => <BlockView key={index} dialog={dialog} block={block} />);
      return (
        <About model={dialog.model} enabled={enabled}>
          {blocks}
        </About>
      );
    }
    case "flags":
      // Rendered by the dialog itself, which owns the search box while it is open.
      return null;
    default:
      return (
        <>
          {section.blocks.map((block, index) => (
            <BlockView key={index} dialog={dialog} block={block} />
          ))}
        </>
      );
  }
}

interface IndexedCore {
  section: Exclude<CoreSection, "site">;
  groups: Group[];
}

interface IndexedPlugin {
  plugin: PluginInfo;
  haystack: string;
  groups: Group[];
}

function filterGroups(groups: readonly Group[], predicate: ReturnType<typeof fieldMatches>): Group[] {
  const out: Group[] = [];
  for (const group of groups) {
    const fields = group.fields.filter(([key, field]) => predicate(key, field));
    if (fields.length > 0) out.push({ title: group.title, fields });
  }
  return out;
}

/** Core fields and plugins matching `query`: a plugin by its name or description, or by its fields (shown open). */
export function SearchResults({ dialog, query }: { dialog: Dialog; query: string }) {
  const text = useText();
  const index = useMemo(() => {
    const core: IndexedCore[] = [];
    for (const name of Object.keys(CORE_SECTIONS) as CoreSection[]) {
      // The site section has no card of its own; its flag list is edited in the Flags section.
      if (name === "site") continue;
      const groups = coreGroups(dialog, name);
      if (groups.length > 0) core.push({ section: name, groups });
    }
    const plugins: IndexedPlugin[] = dialog.plugins.map((plugin) => ({
      plugin,
      haystack: `${plugin.name}\0${plugin.description ?? ""}\0${plugin.id}`.toLowerCase(),
      groups: groupFields(plugin.config, dialog.platform, dialog.localizer(plugin.id)),
    }));
    return { core, plugins };
  }, [dialog.plugins, dialog.platform, dialog.localizer, dialog.model]);

  const needle = query.toLowerCase();
  const filter = fieldMatches(needle);
  const results: ComponentChildren[] = [];

  for (const entry of index.core) {
    const groups = filterGroups(entry.groups, filter);
    if (groups.length === 0) continue;
    results.push(
      <CoreCards
        key={entry.section}
        dialog={dialog}
        section={entry.section}
        groups={groups}
        title={coreSectionLabel(text, entry.section)}
        joinTitle
      />,
    );
  }
  for (const entry of index.plugins) {
    if (entry.haystack.includes(needle)) {
      results.push(<PluginCard key={entry.plugin.id} dialog={dialog} plugin={entry.plugin} />);
      continue;
    }
    const groups = filterGroups(entry.groups, filter);
    if (groups.length > 0)
      results.push(<PluginCard key={entry.plugin.id} dialog={dialog} plugin={entry.plugin} forceOpen groups={groups} />);
  }

  if (results.length === 0) return <div class="empty">{text("settings-ui.no-match", { query })}</div>;
  return <>{results}</>;
}
