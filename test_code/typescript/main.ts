// trace typescript test code: call chains with guard conditions.

function top(x: number): void {
	if (x > 1) {
		middle(x);
	}
	middle(-x);
}

function middle(x: number) {
	for (const i of xs) helper(i);
	const arrow = (y) => leaf(y);
	arrow(1);
}

async function helper(i: number) {
	await leaf(i);
}

function leaf(i: number) {
	return String(i);
}

class C {
	method() {
		return top(1);
	}
}

function main(): void {
	top(5);
	new C().method();
}

main();