/** The URL of a file under public/: `asset("ads/launch/blip.wav")`. */
export const asset = (src: string) => "/" + src.replace(/^\/+/, "");
