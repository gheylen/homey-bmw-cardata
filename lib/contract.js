'use strict';

/**
 * Everything BMW names: hosts, paths, scopes, error ids and data keys.
 * Sources: BMW's CarData integration guide 1.6 (2026-07-30), its two Swagger
 * files and the telematics data catalogue, read 2026-12-22 (docs/cardata.md).
 */
const AUTH = Object.freeze({
  deviceCodeUrl: 'https://customer.bmwgroup.com/gcdm/oauth/device/code',
  tokenUrl: 'https://customer.bmwgroup.com/gcdm/oauth/token',
  deviceGrant: 'urn:ietf:params:oauth:grant-type:device_code',
  baseScopes: ['authenticate_user', 'openid'],
  apiScope: 'cardata:api:read',
  streamScope: 'cardata:streaming:read',
  refreshTokenMs: 1209600 * 1000,
});

const API = Object.freeze({
  baseUrl: 'https://api-cardata.bmwgroup.com',
  headers: { 'x-version': 'v1' },
  /** Requests per account and UTC day. */
  dailyLimit: 50,
});

/** The only requests this app can make. Containers are the user's own field lists, not car settings. */
const ENDPOINTS = Object.freeze({
  mappings: { method: 'GET', path: () => '/customers/vehicles/mappings' },
  basicData: { method: 'GET', path: ({ vin }) => `/customers/vehicles/${vin}/basicData` },
  telematicData: {
    method: 'GET',
    path: ({ vin, containerId }) => `/customers/vehicles/${vin}/telematicData?containerId=${encodeURIComponent(containerId)}`,
  },
  tyres: { method: 'GET', path: ({ vin }) => `/customers/vehicles/${vin}/smartMaintenanceTyreDiagnosis` },
  charges: {
    method: 'GET',
    path: ({ vin, from, to }) => `/customers/vehicles/${vin}/chargingHistory?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
  },
  listContainers: { method: 'GET', path: () => '/customers/containers' },
  createContainer: { method: 'POST', path: () => '/customers/containers' },
  deleteContainer: { method: 'DELETE', path: ({ containerId }) => `/customers/containers/${encodeURIComponent(containerId)}` },
});

/** As BMW's customer portal shows them after creating a stream; its public documents do not. */
const STREAM = Object.freeze({ host: 'customer.streaming-cardata.bmwgroup.com', port: 9000 });

const ERROR_IDS = Object.freeze({
  auth: ['CU-100', 'CU-101', 'CU-102'],
  scope: 'CU-103',
  vin: 'CU-104',
  container: ['CU-105', 'CU-121', 'CU-122'],
  containersFull: 'CU-124',
  quota: 'CU-429',
});

const DOOR = 'vehicle.cabin.door';
const WINDOW = 'vehicle.cabin.window';
const CHARGING = 'vehicle.drivetrain.electricEngine.charging';
const BATTERY = 'vehicle.powertrain.electric.battery';
const AXLE = 'vehicle.chassis.axle';
const LOCATION = 'vehicle.cabin.infotainment.navigation.currentLocation';

const KEYS = Object.freeze({
  odometer: 'vehicle.vehicle.travelledDistance',
  range: 'vehicle.drivetrain.lastRemainingRange',
  fuelRange: 'vehicle.cabin.infotainment.navigation.remainingRange',
  fuelPercent: 'vehicle.drivetrain.fuelSystem.level',
  fuelLitres: 'vehicle.drivetrain.fuelSystem.remainingFuel',
  moving: 'vehicle.isMoving',
  distanceUnit: 'vehicle.cabin.infotainment.displayUnit.distance',

  // the portal offers only the second one for streaming
  lock: [`${DOOR}.lock.status`, `${DOOR}.status`],
  doors: [`${DOOR}.row1.driver.isOpen`, `${DOOR}.row1.passenger.isOpen`, `${DOOR}.row2.driver.isOpen`, `${DOOR}.row2.passenger.isOpen`],
  windows: [
    `${WINDOW}.row1.driver.status`, `${WINDOW}.row1.passenger.status`,
    `${WINDOW}.row2.driver.status`, `${WINDOW}.row2.passenger.status`,
  ],
  rearWindow: 'vehicle.body.trunk.window.isOpen',
  // a split tailgate or barn doors report each part
  trunk: ['vehicle.body.trunk.isOpen', ...['', 'left.', 'right.', 'upper.', 'lower.'].map((part) => `vehicle.body.trunk.${part}door.isOpen`)],
  hood: 'vehicle.body.hood.isOpen',
  sunroof: 'vehicle.cabin.sunroof.status',
  sunroofOverall: 'vehicle.cabin.sunroof.overallStatus',
  sunroofTilt: 'vehicle.cabin.sunroof.tiltStatus',
  convertible: 'vehicle.cabin.convertible.roofStatus',
  // the folding roof of a MINI convertible, to be read together with the one above
  foldingRoof: 'vehicle.cabin.convertible.roofRetractableStatus',
  alarm: 'vehicle.vehicle.antiTheftAlarmSystem.alarm.isOn',

  aux: {
    voltage: 'vehicle.electricalSystem.battery.voltage',
    charge: 'vehicle.electricalSystem.battery.stateOfCharge',
    recharge: 'vehicle.electricalSystem.battery.serviceDemand.recharge',
    replace: 'vehicle.electricalSystem.battery.serviceDemand.replace',
  },
  serviceDistance: 'vehicle.status.serviceDistance.next',
  inspectionDate: 'vehicle.status.serviceTime.inspectionDateLegal',
  // lists, each in one text
  services: 'vehicle.status.conditionBasedServices',
  warnings: 'vehicle.status.checkControlMessages',

  soc: [`${BATTERY}.stateOfCharge.displayed`, 'vehicle.drivetrain.batteryManagement.header', `${CHARGING}.level`],
  socTarget: `${BATTERY}.stateOfCharge.target`,
  batteryHealth: `${BATTERY}.stateOfHealth.displayed`,
  electricRange: ['vehicle.drivetrain.electricEngine.kombiRemainingElectricRange', 'vehicle.drivetrain.electricEngine.remainingElectricRange'],
  chargingStatus: `${CHARGING}.status`,
  chargingPower: `${BATTERY}.charging.power`,
  chargingMinutes: [`${CHARGING}.timeRemaining`, `${CHARGING}.timeToFullyCharged`],
  plug: ['vehicle.body.chargingPort.combinedStatus', 'vehicle.body.chargingPort.statusClearText', `${CHARGING}.connectorStatus`],
  portPlugged: 'vehicle.powertrain.tractionBattery.charging.port.anyPosition.isPlugged',
  climate: 'vehicle.vehicle.preConditioning.activity',
  comfort: 'vehicle.cabin.hvac.preconditioning.status.comfortState',

  tyres: {
    front_left: `${AXLE}.row1.wheel.left.tire`,
    front_right: `${AXLE}.row1.wheel.right.tire`,
    rear_left: `${AXLE}.row2.wheel.left.tire`,
    rear_right: `${AXLE}.row2.wheel.right.tire`,
  },
  latitude: `${LOCATION}.latitude`,
  longitude: `${LOCATION}.longitude`,
});

const TYRE_KEYS = Object.values(KEYS.tyres).flatMap((base) => [`${base}.pressure`, `${base}.pressureTarget`]);

/** Every key the app reads, in a stable order: this is what its container asks BMW for. */
const ALL_KEYS = Object.freeze([
  ...Object.values(KEYS).flatMap((v) => {
    if (typeof v === 'string') return [v];
    if (Array.isArray(v)) return v;
    return v === KEYS.tyres ? TYRE_KEYS : Object.values(v);
  }),
].sort());

const LOCATION_KEYS = Object.freeze([KEYS.latitude, KEYS.longitude]);

module.exports = {
  AUTH, API, ENDPOINTS, STREAM, ERROR_IDS, KEYS, ALL_KEYS, LOCATION_KEYS,
};
