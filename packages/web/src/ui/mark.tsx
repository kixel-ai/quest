/**
 * The logo, both the favicon scripts/assets.ts writes and the header's mark: an amber speech bubble holding a dark
 * "!", a game's quest marker. Its straight edges fall on whole pixels at 16px, so the tab icon stays sharp.
 */
export function Mark(props: { class?: string }) {
	return (
		<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" class={props.class} aria-hidden="true">
			<path d="M12 0H52Q64 0 64 12V36Q64 48 52 48H30L14 62L17 48H12Q0 48 0 36V12Q0 0 12 0Z" fill="#ffb020" />
			<rect x="28" y="8" width="8" height="20" rx="4" fill="#07090d" />
			<circle cx="32" cy="36" r="4" fill="#07090d" />
		</svg>
	);
}
