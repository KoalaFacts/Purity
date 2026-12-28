import { state, type StateAccessor } from '@purityjs/core';

// Generate the workload locally. No order data or live feed crosses the network.
export const firstNames = [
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
export const lastNames = [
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
export const cities = [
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
export const services = [
  'Express',
  'Standard',
  'Standard',
  'Priority',
  'Express',
  'Standard',
  'Express',
];
export const stages = ['Queued', 'Packing', 'In transit', 'Delivered'];

const initialStages = [2, 1, 3, 0, 2, 3, 1, 0, 2];

export class OrderDetails {
  note = '';
  draft?: string;
  private readonly initialStage: number;
  private progress?: StateAccessor<number>;

  constructor(index: number) {
    this.initialStage = initialStages[index % initialStages.length];
  }

  // Filtering needs no reactive state. Allocate it on the first read or scan.
  get stage() {
    return (this.progress ??= state(this.initialStage));
  }
}
