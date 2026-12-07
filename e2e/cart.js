export function total(items) {
<<<<<<< HEAD
  return items.reduce((n, i) => n + i.price, 0);
=======
  return items.reduce((n, i) => n + i.price * i.qty, 0);
>>>>>>> feature/qty
}

// unrelated edit
// another edit
// edit 4
