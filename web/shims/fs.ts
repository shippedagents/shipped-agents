const unavailable = () => {
  throw new Error("The browser has no file system: read files through a file input.");
};

export const closeSync = unavailable;
export const constants = {};
export const fstatSync = unavailable;
export const openSync = unavailable;
export const readdirSync = unavailable;
export const readFileSync = unavailable;
