// Turn triage findings into ordered repair tickets.
const RULE_GROUPS = [
  { prefix: 'sec', kind: 'security', title: 'Security findings', rules: ['javascript:S1523', 'javascript:S2068', 'javascript:S4721', 'javascript:S2245', 'javascript:S5332', 'javascript:S2077'] },
  { prefix: 'complexity', kind: 'complexity', title: 'Cognitive complexity', rules: ['javascript:S3776'] },
  { prefix: 'smell', kind: 'maintainability', title: 'Code smells', rules: null },
];

const PRIORITY = { security: 0, flaky: 1, bug: 2, maintainability: 3, complexity: 4 };

function slug(text) {
  return text.toLowerCase().replace(/\.[a-z]+$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/** Map a flaky test name to the source file most likely at fault: "<area>: ..." -> src/<area>.js */
function flakyTicket(testName) {
  const area = slug(testName.split(':')[0] || testName);
  const symptom = /ttl|clock|expir|time/i.test(testName) ? 'clock' : /concurrent|race|share|parallel/i.test(testName) ? 'race' : 'flake';
  return {
    key: `flaky-${area}-${symptom}`,
    kind: 'flaky',
    title: `Flaky test: ${testName}`,
    files: [`src/${area}.js`],
    issues: [],
    tests: [testName],
  };
}

export function planRemediation({ issues, flaky }) {
  const tickets = new Map();
  for (const issue of issues) {
    if (issue.type === 'BUG') {
      const key = `bug-${slug(issue.file.split('/').pop())}`;
      if (!tickets.has(key)) tickets.set(key, { key, kind: 'bug', title: `Bugs in ${issue.file}`, files: [issue.file], issues: [], tests: [] });
      tickets.get(key).issues.push(issue);
      continue;
    }
    const group = RULE_GROUPS.find((g) => g.rules === null || g.rules.includes(issue.rule));
    const key = `${group.prefix}-${slug(issue.file.split('/').pop())}`;
    if (!tickets.has(key)) tickets.set(key, { key, kind: group.kind, title: `${group.title} in ${issue.file}`, files: [issue.file], issues: [], tests: [] });
    tickets.get(key).issues.push(issue);
  }
  for (const t of flaky.flakyTests) {
    const ticket = flakyTicket(t);
    if (tickets.has(ticket.key)) tickets.get(ticket.key).tests.push(t);
    else tickets.set(ticket.key, ticket);
  }
  return [...tickets.values()].sort((a, b) => PRIORITY[a.kind] - PRIORITY[b.kind] || a.key.localeCompare(b.key));
}
