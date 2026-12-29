/** A picture in the bundle, as a `data:` address (the `dataurl` loader in esbuild.config.mjs). */
declare module "*.webp" {
	const url: string;
	export default url;
}
