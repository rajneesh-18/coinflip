let balance = 0;

export function setBalance(value) {
  balance = value;
}

export function getBalance() {
  return balance;
}

export async function changeBalance(amount) {
  await new Promise((resolve) => setTimeout(resolve, Math.random() * 10));
  const current = balance;
  await new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
  balance = current + amount;
}
