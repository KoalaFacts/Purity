import { state, type StateAccessor } from '@purityjs/core';

// Generate the workload locally. No order data or live feed crosses the network.
const first = [
  'Mia',
  'Ethan',
  'Sofia',
  'Noah',
  'Chloe',
  'Leo',
  'Ava',
  'James',
  'Grace',
  'Hugo',
  'Zoe',
  'Kai',
  'Nora',
  'Ivy',
  'Oliver',
  'Theo',
  'Maya',
];
const last = [
  'Chen',
  'Brooks',
  'Patel',
  'Ellis',
  'Nguyen',
  'Reed',
  'Santos',
  'Wilson',
  'Ito',
  'Foster',
  'Shah',
  'Green',
  'Kim',
  'Hayes',
  'Martin',
  'Nair',
  'Park',
  'Wright',
  'Bell',
];
const cities = [
  'Melbourne',
  'Brisbane',
  'Perth',
  'Adelaide',
  'Canberra',
  'Hobart',
  'Newcastle',
  'Darwin',
  'Geelong',
  'Gold Coast',
  'Bendigo',
];
const services = ['Express', 'Standard', 'Standard', 'Priority', 'Express', 'Standard', 'Express'];
export const stages = ['Queued', 'Packing', 'In transit', 'Delivered'];

const initialStages = [2, 1, 3, 0, 2, 3, 1, 0, 2];

export class Order {
  readonly id: number;
  readonly name: string;
  readonly city: string;
  readonly service: string;
  readonly initials: string;
  readonly tone: string;
  readonly search: string;
  note = '';
  draft?: string;
  private readonly initialStage: number;
  private progress?: StateAccessor<number>;

  constructor(index: number) {
    const given = first[index % first.length];
    const family = last[(index * 5) % last.length];
    this.id = 50000 - index;
    this.name = given + ' ' + family;
    this.city = cities[(index * 7) % cities.length];
    this.service = services[index % services.length];
    this.initials = given[0] + family[0];
    this.tone = String(index % 3);
    this.search = `#${this.id} ${this.name} ${this.city}`.toLowerCase();
    this.initialStage = initialStages[index % initialStages.length];
  }

  // Filtering needs no reactive state. Allocate it on the first read or scan.
  get stage() {
    return (this.progress ??= state(this.initialStage));
  }
}

export function makeOrders() {
  return Array.from({ length: 10_000 }, (_, index) => new Order(index));
}
