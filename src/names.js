'use strict';
// Plain, common names for accounts that are created without a name typed in.
const FIRST = ['James', 'Oliver', 'Harry', 'Jack', 'George', 'Noah', 'Leo', 'Oscar', 'Charlie', 'Henry', 'Thomas', 'Daniel', 'Samuel', 'Ethan', 'Lucas',
  'Emma', 'Olivia', 'Amelia', 'Isla', 'Ava', 'Mia', 'Grace', 'Sophie', 'Emily', 'Charlotte', 'Lily', 'Chloe', 'Hannah', 'Ella', 'Lucy'];
const LAST = ['Smith', 'Jones', 'Taylor', 'Brown', 'Wilson', 'Evans', 'Thomas', 'Johnson', 'Roberts', 'Walker', 'Wright', 'Robinson', 'Thompson', 'White',
  'Hughes', 'Edwards', 'Green', 'Hall', 'Wood', 'Harris', 'Lewis', 'Martin', 'Jackson', 'Clarke', 'Clark', 'Turner', 'Hill', 'Scott', 'Cooper', 'Morris'];
const pick = (list, rand) => list[Math.floor(rand() * list.length)];
const randomName = (rand = Math.random) => ({ firstName: pick(FIRST, rand), lastName: pick(LAST, rand) });
module.exports = { randomName };
