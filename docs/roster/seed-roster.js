// Run once in the browser console on https://shuttle.3apes.club after the /club rule is published.
// Seeds club/roster with the 23 club players, reusing existing Shuttle ids and UPI IDs. Safe to re-run (merge).
(async () => {
  const db = await window.__shuttleDb;
  const legacy = ((await db.doc("splitter/current").get()).data() || {}).players || {};
  const known = { Chethan:"v0rtr9l", Adi:"y89hobm", Timmy:"i1j9c8e", Srini:"cgueerd", Babu:"dyxq20j", Raghav:"mh9vs01", Gopi:"qlzv6vf" };
  const names = ["Babu","Raghav","Chethan","Adi","Srini","Nagaraj","Arun","Gopi","Bharath","Suresh","Sagar","Mohan","Hemanth","Roshan","Timmy","JP","Vicky","Praveen","Sandy","Shalom","Balaji","Raunaq","Dr. Ravi"];
  const byName = {}; for (const [id, v] of Object.entries(legacy)) if (v && v.name) byName[v.name.trim().toLowerCase()] = id;
  const players = {};
  names.forEach((name, i) => {
    const id = known[name] || byName[name.toLowerCase()] || Math.random().toString(36).slice(2, 9);
    const p = { name, order: i };
    if (legacy[id] && legacy[id].upi) p.upi = legacy[id].upi;
    players[id] = p;
  });
  // keep any other legacy players (marked removed if they were removed) so old games still show names
  for (const [id, v] of Object.entries(legacy)) if (!players[id] && v && v.name) players[id] = { ...v, order: 100 + (v.order || 0) };
  await db.doc("club/roster").update({ players });
  console.log("roster seeded", Object.keys(players).length);
})();
