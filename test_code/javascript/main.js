// trace javascript test code: call chains with guard conditions.

const foo = function (a) {
	if (a) helper();
};

function helper() {
	bar();
}

function bar() {}

const arrow = () => {
	baz();
};

function baz() {}

function main() {
	foo(true);
	arrow();
}

main();