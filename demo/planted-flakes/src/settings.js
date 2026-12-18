let settings = { theme: 'default' };

export async function loadSettings(read) {
  read().then((value) => {
    settings = value;
  });
  await new Promise((resolve) => setTimeout(resolve, Math.random() * 8));
}

export function getSettings() {
  return settings;
}
