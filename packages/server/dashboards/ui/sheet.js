// The detail drawer.

import { $, button, icon } from "./display.js";

let beforeFocus;
export function closeSheet() {
	$("drawer").className = "";
	$("drawer").innerHTML = "";
	$("app").inert = false;
	document.body.style.overflow = "";
	if (beforeFocus?.isConnected) beforeFocus.focus({ preventScroll: true });
	beforeFocus = null;
}
export function openSheet(t, content) {
	const drawer = $("drawer");
	if (!drawer.classList.contains("open")) beforeFocus = document.activeElement;
	drawer.className = "open";
	drawer.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-label="Details"><div class="split"><span class="title">${t}</span>${button("close", icon("close", 19), "iconBtn", "Close details")}</div>${content}</div>`;
	$("app").inert = true;
	document.body.style.overflow = "hidden";
	drawer.querySelector("button").focus({ preventScroll: true });
}
