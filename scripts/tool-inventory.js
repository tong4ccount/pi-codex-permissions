// Temporary Pi extension. No tools are called and no policy is changed.
// pi -e ./scripts/tool-inventory.js --no-session -p /tool-inventory
const hints = ['readOnlyHint', 'destructiveHint', 'openWorldHint', 'idempotentHint'];

function field(value) {
  return String(value ?? '-').replace(/[\x00-\x1f\x7f-\x9f]/g, '?');
}

export function inventory(pi) {
  const active = new Set(pi.getActiveTools());
  const tools = pi.getAllTools();
  const rows = [['Tool', 'Active', 'Exposure', 'ReadOnly', 'Destructive', 'OpenWorld', 'Idempotent', 'Source', 'Scope', 'Path']];
  for (const tool of [...tools].sort((a, b) => a.name.localeCompare(b.name))) {
    const flags = hints.map(key => {
      const value = tool.annotations?.[key];
      return value === true ? 'yes' : value === false ? 'no' : '-';
    });
    rows.push([field(tool.name), active.has(tool.name) ? 'yes' : 'no',
      field(tool.exposure), ...flags, field(tool.sourceInfo?.source),
      field(tool.sourceInfo?.scope), field(tool.sourceInfo?.path)]);
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map(row => row[i].length)));
  const lines = rows.map(row => row.map((s, i) => s.padEnd(widths[i])).join('  ').trimEnd());
  lines.push(`${tools.length} registered tools. - = not declared. Active does not mean permitted.`);
  return lines.join('\n');
}

export default function toolInventory(pi) {
  pi.registerCommand('tool-inventory', {
    description: 'List tool metadata without invoking tools or changing permissions',
    handler: async (_, ctx) => {
      const report = inventory(pi);
      if (ctx.mode === 'print') process.stdout.write(report + '\n');
      else ctx.ui.notify(report, 'info');
    },
  });
}
