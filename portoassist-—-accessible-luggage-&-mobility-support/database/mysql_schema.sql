-- PortoAssist Relational Database Schema (MySQL 8.0+)
-- Compatible with MySQL Workbench for standalone Spring Boot deployment

CREATE DATABASE IF NOT EXISTS portoassist_db;
USE portoassist_db;

CREATE TABLE users (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  full_name VARCHAR(120) NOT NULL,
  email VARCHAR(160) NOT NULL UNIQUE,
  phone VARCHAR(24) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('PASSENGER', 'HELPER', 'ADMIN') NOT NULL,
  preferred_language VARCHAR(16) NOT NULL DEFAULT 'en',
  account_status ENUM('ACTIVE', 'BLOCKED') NOT NULL DEFAULT 'ACTIVE',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE user_sessions (
  session_id VARCHAR(64) PRIMARY KEY,
  user_id BIGINT NOT NULL,
  role ENUM('PASSENGER', 'HELPER', 'ADMIN') NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NOT NULL,
  CONSTRAINT fk_session_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE passengers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL UNIQUE,
  age INT NULL,
  accessibility_requirements TEXT NULL,
  emergency_contact VARCHAR(60) NULL,
  CONSTRAINT fk_passenger_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE helpers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL UNIQUE,
  avatar_url MEDIUMTEXT NULL,
  languages_known VARCHAR(255) NOT NULL,
  experience_years INT NOT NULL DEFAULT 1,
  assistance_categories VARCHAR(255) NOT NULL,
  current_location VARCHAR(255) NOT NULL,
  lat DOUBLE NOT NULL,
  lng DOUBLE NOT NULL,
  gps_lat DOUBLE NULL,
  gps_lng DOUBLE NULL,
  gps_updated_at TIMESTAMP NULL,
  max_bags INT NOT NULL DEFAULT 6,
  max_weight_kg INT NOT NULL DEFAULT 80,
  is_available BOOLEAN NOT NULL DEFAULT FALSE,
  is_online BOOLEAN NOT NULL DEFAULT FALSE,
  last_active_at TIMESTAMP NULL,
  current_booking_id BIGINT NULL,
  rating DECIMAL(3,2) NOT NULL DEFAULT 0.00,
  total_reviews INT NOT NULL DEFAULT 0,
  completed_jobs INT NOT NULL DEFAULT 0,
  verified_status ENUM('ACTIVE', 'BLOCKED') NOT NULL DEFAULT 'ACTIVE',
  CONSTRAINT fk_helper_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE admin (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL UNIQUE,
  department VARCHAR(100) NOT NULL DEFAULT 'Operations',
  privilege_level VARCHAR(50) NOT NULL DEFAULT 'SUPER_ADMIN',
  CONSTRAINT fk_admin_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE bookings (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  booking_code VARCHAR(32) NOT NULL UNIQUE,
  passenger_id BIGINT NOT NULL,
  passenger_name VARCHAR(120) NOT NULL,
  passenger_phone VARCHAR(24) NOT NULL,
  passenger_email VARCHAR(160) NOT NULL,
  travel_type ENUM('Airport', 'Railway Station', 'Bus Station') NOT NULL,
  pickup_location VARCHAR(255) NOT NULL,
  pickup_lat DOUBLE NOT NULL,
  pickup_lng DOUBLE NOT NULL,
  pickup_place_id VARCHAR(128) NULL,
  dropoff_location VARCHAR(255) NOT NULL,
  dropoff_lat DOUBLE NOT NULL,
  dropoff_lng DOUBLE NOT NULL,
  dropoff_place_id VARCHAR(128) NULL,
  travel_date DATE NOT NULL,
  travel_time VARCHAR(16) NOT NULL,
  num_bags INT NOT NULL DEFAULT 1,
  luggage_weight_kg DOUBLE NOT NULL DEFAULT 10,
  num_passengers INT NOT NULL DEFAULT 1,
  mobility_assistance BOOLEAN NOT NULL DEFAULT FALSE,
  wheelchair_assistance BOOLEAN NOT NULL DEFAULT FALSE,
  assistance_category VARCHAR(120) NULL,
  special_requirements TEXT NULL,
  preferred_language VARCHAR(16) NOT NULL DEFAULT 'en',
  distance_km DOUBLE NOT NULL DEFAULT 1.5,
  estimated_duration_min INT NOT NULL DEFAULT 30,
  luggage_type ENUM('Small', 'Medium', 'Large') NOT NULL DEFAULT 'Medium',
  additional_bags_count INT NOT NULL DEFAULT 0,
  stops_count INT NOT NULL DEFAULT 0,
  base_fare DECIMAL(10,2) NOT NULL,
  distance_fare DECIMAL(10,2) NOT NULL,
  luggage_fare DECIMAL(10,2) NOT NULL,
  stop_fare DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  waiting_minutes INT NOT NULL DEFAULT 0,
  waiting_fare DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  mobility_fare DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  extra_fare DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  estimated_fare DECIMAL(10,2) NOT NULL,
  helper_payment DECIMAL(10,2) NOT NULL DEFAULT 25.00,
  fare_locked BOOLEAN NOT NULL DEFAULT TRUE,
  revised_fare DECIMAL(10,2) NULL,
  revised_helper_payment DECIMAL(10,2) NULL,
  revised_fare_status ENUM('NONE', 'PENDING_APPROVAL', 'APPROVED', 'DECLINED') NOT NULL DEFAULT 'NONE',
  last_assignment_outcome ENUM('NONE', 'REJECTED', 'EXPIRED') NOT NULL DEFAULT 'NONE',
  assigned_helper_id BIGINT NULL,
  helper_accepted_at TIMESTAMP NULL,
  cancelled_at TIMESTAMP NULL,
  cancellation_reason TEXT NULL,
  cancellation_fee DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  cancellation_policy_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  cancellation_charge_status ENUM('NONE', 'WAIVED', 'CHARGED', 'PAID_SIMULATED', 'REFUNDED') NOT NULL DEFAULT 'NONE',
  payment_method ENUM('UPI', 'CASH') NOT NULL DEFAULT 'UPI',
  status ENUM(
    'Booking Requested',
    'Searching for Helper',
    'Helper Assigned',
    'Helper Accepted',
    'Helper On the Way',
    'Helper Arrived',
    'Assistance Started',
    'Assistance Completed',
    'Booking Cancelled'
  ) NOT NULL DEFAULT 'Booking Requested',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_booking_passenger FOREIGN KEY (passenger_id) REFERENCES passengers(id) ON DELETE CASCADE,
  CONSTRAINT fk_booking_assigned_helper FOREIGN KEY (assigned_helper_id) REFERENCES helpers(id) ON DELETE SET NULL
);

CREATE TABLE booking_stops (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  booking_id BIGINT NOT NULL,
  stop_order INT NOT NULL,
  address VARCHAR(255) NOT NULL,
  lat DOUBLE NOT NULL,
  lng DOUBLE NOT NULL,
  place_id VARCHAR(128) NULL,
  CONSTRAINT fk_stop_booking FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE
);

CREATE TABLE helper_assignments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  booking_id BIGINT NOT NULL,
  helper_id BIGINT NOT NULL,
  assignment_type ENUM('AUTO', 'MANUAL') NOT NULL DEFAULT 'AUTO',
  match_score DOUBLE NOT NULL DEFAULT 0,
  eta_minutes INT NOT NULL DEFAULT 5,
  distance_km DOUBLE NOT NULL DEFAULT 0.5,
  status ENUM('PENDING', 'ACCEPTED', 'REJECTED', 'TIMEOUT', 'EXPIRED', 'COMPLETED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
  assigned_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NULL,
  responded_at TIMESTAMP NULL,
  CONSTRAINT fk_assignment_booking FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE,
  CONSTRAINT fk_assignment_helper FOREIGN KEY (helper_id) REFERENCES helpers(id) ON DELETE CASCADE
);

CREATE TABLE pricing_config (
  id INT PRIMARY KEY DEFAULT 1,
  base_booking_charge DECIMAL(10,2) NOT NULL DEFAULT 20.00,
  distance_rate_per_km DECIMAL(10,2) NOT NULL DEFAULT 5.00,
  included_bags INT NOT NULL DEFAULT 2,
  extra_bag_charge DECIMAL(10,2) NOT NULL DEFAULT 5.00,
  stop_charge DECIMAL(10,2) NOT NULL DEFAULT 10.00,
  free_waiting_minutes INT NOT NULL DEFAULT 10,
  waiting_rate_per_minute DECIMAL(10,2) NOT NULL DEFAULT 2.00,
  helper_base_payment DECIMAL(10,2) NOT NULL DEFAULT 25.00,
  helper_minimum_payment DECIMAL(10,2) NOT NULL DEFAULT 25.00,
  helper_distance_rate_per_km DECIMAL(10,2) NOT NULL DEFAULT 3.50,
  helper_included_bags INT NOT NULL DEFAULT 2,
  helper_extra_bag_payment DECIMAL(10,2) NOT NULL DEFAULT 4.00,
  helper_stop_payment DECIMAL(10,2) NOT NULL DEFAULT 5.00,
  request_expiration_seconds INT NOT NULL DEFAULT 90,
  cancellation_policy_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  cancellation_after_accept_multiplier DECIMAL(5,2) NOT NULL DEFAULT 2.00,
  cancellation_after_travel_multiplier DECIMAL(5,2) NOT NULL DEFAULT 2.00,
  cancellation_legal_max_cap DECIMAL(10,2) NULL,
  cancellation_policy_version VARCHAR(32) NOT NULL DEFAULT 'v1',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

CREATE TABLE payments (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  booking_id BIGINT NOT NULL UNIQUE,
  amount DECIMAL(10,2) NOT NULL,
  method ENUM('UPI', 'CASH') NOT NULL,
  upi_id VARCHAR(120) NULL,
  transaction_ref VARCHAR(80) NOT NULL,
  status ENUM('PENDING', 'PAID_SIMULATED', 'CASH_DUE', 'REFUNDED') NOT NULL DEFAULT 'PENDING',
  paid_at TIMESTAMP NULL,
  CONSTRAINT fk_payment_booking FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE
);

CREATE TABLE reviews (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  booking_id BIGINT NOT NULL UNIQUE,
  passenger_id BIGINT NOT NULL,
  helper_id BIGINT NOT NULL,
  rating INT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_review_booking FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE,
  CONSTRAINT fk_review_passenger FOREIGN KEY (passenger_id) REFERENCES passengers(id) ON DELETE CASCADE,
  CONSTRAINT fk_review_helper FOREIGN KEY (helper_id) REFERENCES helpers(id) ON DELETE CASCADE
);

CREATE TABLE notifications (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  booking_id BIGINT NULL,
  type VARCHAR(48) NOT NULL,
  title VARCHAR(160) NOT NULL,
  message TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_notif_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_notif_booking FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE SET NULL
);

CREATE TABLE otp_verification (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  booking_id BIGINT NOT NULL UNIQUE,
  otp_code VARCHAR(12) NOT NULL,
  qr_token VARCHAR(128) NOT NULL,
  is_verified BOOLEAN NOT NULL DEFAULT FALSE,
  attempts INT NOT NULL DEFAULT 0,
  verified_at TIMESTAMP NULL,
  verified_by_helper_id BIGINT NULL,
  CONSTRAINT fk_otp_booking FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE,
  CONSTRAINT fk_otp_helper FOREIGN KEY (verified_by_helper_id) REFERENCES helpers(id) ON DELETE SET NULL
);

CREATE TABLE support_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  booking_id BIGINT NULL,
  category VARCHAR(64) NOT NULL,
  subject VARCHAR(180) NOT NULL,
  description TEXT NOT NULL,
  status ENUM('OPEN', 'IN_PROGRESS', 'RESOLVED') NOT NULL DEFAULT 'OPEN',
  admin_response TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_support_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_support_booking FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE SET NULL
);
