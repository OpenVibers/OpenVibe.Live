-- phase: migrate
-- A channel membership is $5 a month (the owner, 12-22), as Billing's default tier 1 has been since OpenVibe.Billing #528.
-- Live kept the old seed, so /api/payments/config still said 4.99. A price somebody set on purpose stays.
UPDATE site_settings SET value = '5' WHERE key = 'sub_price_usd' AND value = '4.99';
