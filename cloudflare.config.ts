import { defineConfig } from "cf/config";

export default defineConfig({
	accountId: "440e7b1dda326614729fce463b0d6c33",
	worker: {
		name: "lukasmurdock-games",
		compatibilityDate: "2026-08-08",
		entrypoint: "./worker/index.ts",
		observability: {
			enabled: true,
		},
		assets: {
			htmlHandling: "auto-trailing-slash",
			notFoundHandling: "404-page",
			runWorkerFirst: [
				"/api/*",
			],
		},
		domains: [
			"games.lukasmurdock.com",
		],
	},
});
