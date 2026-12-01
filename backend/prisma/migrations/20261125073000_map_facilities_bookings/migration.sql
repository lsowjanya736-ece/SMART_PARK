-- Preserve existing rows while exposing the requested table names.
RENAME TABLE `ParkingFacility` TO `facilities`;
RENAME TABLE `Booking` TO `bookings`;
