-- PortoAssist Development-Only Database Reset Script (MySQL 8.0+)
-- Safely deletes all Passenger, Helper, Session, Booking, Payment, Review, and Notification test records
-- while preserving all table definitions and pricing_config / system configuration rows.
-- DO NOT RUN IN PRODUCTION.

USE portoassist_db;

START TRANSACTION;

-- Delete dependent child tables first in strict foreign-key-safe order
DELETE FROM notifications;
DELETE FROM reviews;
DELETE FROM otp_verification;
DELETE FROM payments;
DELETE FROM booking_stops;
DELETE FROM helper_assignments;
DELETE FROM support_requests;
DELETE FROM bookings;
DELETE FROM user_sessions;
DELETE FROM passengers;
DELETE FROM helpers;
DELETE FROM users;

-- Reset AUTO_INCREMENT counters for fresh development test IDs
ALTER TABLE notifications AUTO_INCREMENT = 1;
ALTER TABLE reviews AUTO_INCREMENT = 1;
ALTER TABLE otp_verification AUTO_INCREMENT = 1;
ALTER TABLE payments AUTO_INCREMENT = 1;
ALTER TABLE booking_stops AUTO_INCREMENT = 1;
ALTER TABLE helper_assignments AUTO_INCREMENT = 1;
ALTER TABLE support_requests AUTO_INCREMENT = 1;
ALTER TABLE bookings AUTO_INCREMENT = 1;
ALTER TABLE passengers AUTO_INCREMENT = 1;
ALTER TABLE helpers AUTO_INCREMENT = 1;
ALTER TABLE users AUTO_INCREMENT = 1;

COMMIT;

-- Verify pricing_config remains intact and user/booking tables are empty:
SELECT 'users' AS tbl, COUNT(*) AS cnt FROM users
UNION ALL SELECT 'passengers', COUNT(*) FROM passengers
UNION ALL SELECT 'helpers', COUNT(*) FROM helpers
UNION ALL SELECT 'bookings', COUNT(*) FROM bookings
UNION ALL SELECT 'pricing_config', COUNT(*) FROM pricing_config;
