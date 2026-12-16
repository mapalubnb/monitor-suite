// Only installed suite commands. Arguments are supported for log line counts.
export function parseManagementCommand(text) {
  const [name, count, ...extra] = text.trim().split(/\s+/);
  if (!/^(?:(?:fm|fl|cas|bot|mon)-(?:status|log|restart|stop)|(?:fm|fl)-check|mon-help)$/.test(name)) return null;
  if (extra.length || (count !== undefined && (!name.endsWith('-log') || !/^[1-9]\d{0,3}$/.test(count) || Number(count) > 1000))) return null;
  return { name, args: count ? [count] : [], affectsBot: /^(bot|mon)-(restart|stop)$/.test(name) };
}
