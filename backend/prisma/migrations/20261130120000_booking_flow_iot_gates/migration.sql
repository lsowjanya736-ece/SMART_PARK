-- Add explicit occupancy, entry, and exit sensor roles. Existing devices remain occupancy sensors.
ALTER TABLE `IotDevice`
  ADD COLUMN `sensorType` ENUM('OCCUPANCY', 'ENTRY', 'EXIT') NOT NULL DEFAULT 'OCCUPANCY',
  MODIFY COLUMN `slotId` VARCHAR(191) NULL;

CREATE TABLE `IotGateEvent` (
  `id` VARCHAR(191) NOT NULL,
  `deviceId` VARCHAR(191) NOT NULL,
  `vehicleNumber` VARCHAR(191) NULL,
  `receivedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX `IotGateEvent_deviceId_receivedAt_idx`(`deviceId`, `receivedAt`),
  PRIMARY KEY (`id`),
  CONSTRAINT `IotGateEvent_deviceId_fkey` FOREIGN KEY (`deviceId`) REFERENCES `IotDevice`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
