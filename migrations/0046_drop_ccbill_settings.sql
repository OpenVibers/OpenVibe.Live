-- phase: migrate
-- CCBill is gone (the owner, 12-05: "remove ccbill support entirely"; Billing #389 dropped its adapter). Its settings
-- rows (0002_live.sql seeded six ccbill_* keys) are read by nothing: Live offers stripe, paypal, crypto and powerchat.
DELETE FROM site_settings WHERE key LIKE 'ccbill\_%' ESCAPE '\';
