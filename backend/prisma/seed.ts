import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { PrismaClient, IotSensorType } from '@prisma/client';

const prisma = new PrismaClient();
const prototypeFacilityId = 'demo-grand-central';
const prototypeFacility = {
  id: prototypeFacilityId,
  name: 'SmartPark IoT Prototype',
  address: 'Indiranagar, Bengaluru',
};
const legacyFacilityId = 'smartpark-legacy';

async function ensureLegacyFacility() {
  await prisma.parkingFacility.upsert({
    where: { id: legacyFacilityId },
    update: {},
    create: { id: legacyFacilityId, name: 'Legacy bookings', address: 'Existing records' },
  });
}

async function retireSampleFacility(facilityId: string) {
  const slots = await prisma.parkingSlot.findMany({
    where: { facilityId },
    include: { _count: { select: { bookings: true, readings: true } }, device: true },
  });
  const preserveHistory = slots.some(slot => slot._count.bookings > 0 || slot._count.readings > 0 || slot.device);
  if (preserveHistory) {
    await ensureLegacyFacility();
    for (const slot of slots) {
      if (slot._count.bookings > 0 || slot._count.readings > 0 || slot.device) {
        await prisma.parkingSlot.update({ where: { id: slot.id }, data: { facilityId: legacyFacilityId } });
      } else {
        await prisma.parkingSlot.delete({ where: { id: slot.id } });
      }
    }
  } else if (slots.length) {
    await prisma.parkingSlot.deleteMany({ where: { facilityId } });
  }
  await prisma.parkingFacility.deleteMany({ where: { id: facilityId } });
}

async function main() {
  await prisma.parkingFacility.upsert({
    where: { id: prototypeFacility.id },
    update: { name: prototypeFacility.name, address: prototypeFacility.address },
    create: prototypeFacility,
  });

  // Keep any bookings attached to the old sample slots while moving those
  // slots out of the eight-slot prototype facility.
  const oldSlots = await prisma.parkingSlot.findMany({
    where: { facilityId: prototypeFacilityId, label: { notIn: Array.from({ length: 8 }, (_, i) => `S${i + 1}`) } },
    include: { _count: { select: { bookings: true, readings: true } }, device: true },
  });
  if (oldSlots.some(slot => slot._count.bookings > 0 || slot._count.readings > 0 || slot.device)) {
    await ensureLegacyFacility();
    for (const slot of oldSlots) {
      if (slot._count.bookings > 0 || slot._count.readings > 0 || slot.device) {
        await prisma.parkingSlot.update({ where: { id: slot.id }, data: { facilityId: legacyFacilityId } });
      } else {
        await prisma.parkingSlot.delete({ where: { id: slot.id } });
      }
    }
  } else if (oldSlots.length) {
    await prisma.parkingSlot.deleteMany({ where: { id: { in: oldSlots.map(slot => slot.id) } } });
  }

  // Retire only the fixture facilities from the previous starter seed. Keep
  // their reservations and IoT history under Legacy bookings when present.
  for (const fixtureId of ['demo-orchid-park', 'demo-metro-square', 'demo-lakeview']) {
    await retireSampleFacility(fixtureId);
  }

  const prototypeSlots = [] as Array<{ id: string; label: string }>;
  for (let index = 1; index <= 8; index++) {
    const label = `S${index}`;
    const slot = await prisma.parkingSlot.upsert({
      where: { facilityId_label: { facilityId: prototypeFacilityId, label } },
      update: { hourlyRate: 40 },
      create: { facilityId: prototypeFacilityId, label, hourlyRate: 40 },
      select: { id: true, label: true },
    });
    prototypeSlots.push(slot);
  }

  const adminEmail = process.env.ADMIN_EMAIL?.toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (adminEmail && adminPassword) {
    const passwordHash = await bcrypt.hash(adminPassword, 12);
    await prisma.adminUser.upsert({
      where: { email: adminEmail },
      update: { passwordHash },
      create: { email: adminEmail, passwordHash },
    });
  }

  const deviceToken = process.env.IOT_DEVICE_TOKEN;
  if (deviceToken && deviceToken.length >= 24 && !deviceToken.toLowerCase().startsWith('replace-')) {
    const tokenHash = await bcrypt.hash(deviceToken, 12);
    for (const slot of prototypeSlots) {
      await prisma.iotDevice.upsert({
        where: { id: `ESP32-${slot.label}` },
        update: { tokenHash, sensorType: IotSensorType.OCCUPANCY, slotId: slot.id },
        create: { id: `ESP32-${slot.label}`, tokenHash, sensorType: IotSensorType.OCCUPANCY, slotId: slot.id },
      });
    }
    for (const sensorType of [IotSensorType.ENTRY, IotSensorType.EXIT]) {
      const id = `ESP32-${sensorType}`;
      await prisma.iotDevice.upsert({
        where: { id },
        update: { tokenHash, sensorType, slotId: null },
        create: { id, tokenHash, sensorType, slotId: null },
      });
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
