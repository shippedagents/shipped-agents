/** The Shipped mark (shipped.bond's drawing): seven sheared bands in fine lines and a solid S, in a 32-unit box. */
export const MARK = {
  frame: "M12.370 2.363L26.388 2.363L22.181 10.013L30.423 10.013L19.630 29.637L5.612 29.637L9.819 21.987L1.577 21.987ZM12.666 2.863L25.543 2.863L21.335 10.513L29.577 10.513L19.334 29.137L6.457 29.137L10.665 21.487L2.423 21.487Z",
  s: "M13.303 6.188L24.285 6.188L21.906 10.513L15.616 10.513L13.787 13.838L25.283 13.838L18.697 25.812L7.715 25.812L10.094 21.487L16.384 21.487L18.213 18.162L6.717 18.162Z",
  lines: [
    "M10.552 6.188L13.588 6.188L13.313 6.688L10.277 6.688Z",
    "M8.448 10.013L11.485 10.013L11.210 10.513L8.173 10.513Z",
    "M6.345 13.838L9.381 13.838L9.106 14.338L6.070 14.338Z",
    "M24.997 13.838L28.034 13.838L27.759 14.338L24.722 14.338Z",
    "M4.241 17.662L7.278 17.662L7.003 18.162L3.966 18.162Z",
    "M22.894 17.662L25.930 17.662L25.655 18.162L22.619 18.162Z",
    "M20.790 21.487L23.827 21.487L23.552 21.987L20.515 21.987Z",
    "M18.687 25.312L21.723 25.312L21.448 25.812L18.412 25.812Z",
  ],
} as const;

export const markSvg = (size = 24) =>
  `<svg class="sa-mark" width="${size}" height="${size}" viewBox="0 0 32 32" aria-hidden="true" focusable="false"><path d="${MARK.frame}" class="sa-mark-line" fill-rule="evenodd"/>${MARK.lines.map((d) => `<path d="${d}" class="sa-mark-line"/>`).join("")}<path d="${MARK.s}" class="sa-mark-s"/></svg>`;
