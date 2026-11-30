// Test stub for the reservation gate. Prints a reservation that a person has taken: an assignee
// is present, so the gate must refuse before the provider opens. The issue identifier arrives as
// the only argument and is echoed back, which is what the live reader does.
const issue = process.argv[2];
process.stdout.write(
  JSON.stringify({
    identifier: issue,
    state: { name: "Ready" },
    assignee: { id: "person" },
    delegate: { id: "delegate-feeder" },
  }),
);
