CREATE TABLE IF NOT EXISTS bulk_free_imports (
  id VARCHAR(36) PRIMARY KEY,
  fingerprint VARCHAR(64) NOT NULL UNIQUE,
  issuerId VARCHAR(36) NOT NULL,
  fileName VARCHAR(120) NOT NULL,
  totalRecords INT NOT NULL,
  createdAt VARCHAR(30) NOT NULL,
  FOREIGN KEY(issuerId) REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS bulk_free_rows (
  importId VARCHAR(36) NOT NULL,
  rowNumber INT NOT NULL,
  payload TEXT NOT NULL,
  status VARCHAR(20) NOT NULL,
  errorDescription VARCHAR(200) NULL,
  allowDuplicate INT NOT NULL DEFAULT 0,
  generationAttempts INT NOT NULL DEFAULT 0,
  bookingId VARCHAR(36) NULL UNIQUE,
  providerMessageId VARCHAR(160) NULL,
  lastSendStartedAt VARCHAR(30) NULL,
  PRIMARY KEY(importId, rowNumber),
  FOREIGN KEY(importId) REFERENCES bulk_free_imports(id),
  FOREIGN KEY(bookingId) REFERENCES bookings(id)
);
