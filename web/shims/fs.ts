const unavailable = () => {
  throw new Error("The browser has no file system: read files through a file input.");
};

export const lstatSync = unavailable;
export const readdirSync = unavailable;
export const readFileSync = unavailable;
