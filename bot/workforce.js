// AUTO-GENERATED from policies/workforce.json — do not hand-edit.
// The learned workforce plan (bot/governor.js): harvestWorkSlack = harvesters only while their WORK < the WORK that
// drains every source x (1 + slack) (null = no cap); transporterMax / upgraderMax = headcount caps;
// upgradeReserveGate = a 2nd+ upgrader only while containers/storage are at least this full (0..1).
module.exports = {"harvestWorkSlack":1,"transporterMax":5,"upgraderMax":5,"upgradeReserveGate":0.6};
