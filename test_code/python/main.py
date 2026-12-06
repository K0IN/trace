"""trace python test code: call chains with guard conditions."""

import os


def top(x):
    if x > 1:
        return middle(x)
    return middle(-x)


def middle(x):
    for i in range(x):
        helper(i)
    return helper(-x)


def helper(i):
    return leaf(i)


def leaf(i):
    return str(i)


class C:
    def method(self):
        return top(1)


def main():
    print(top(5))
    print(C().method())


if __name__ == "__main__":
    main()