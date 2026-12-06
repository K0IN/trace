package main

import "fmt"

func add(a, b int) int {
	return a + b
}

func subtract(a, b int) int {
	return a - b
}

func nestedCalc(n int) int {
	if n <= 0 {
		return 0
	}
	if n == 1 {
		return 42
	}
	left := nestedCalc(n - 1)
	right := nestedCalc(n - 2)
	return add(left, subtract(right, n))
}

func main() {
	x := 0
	x = add(x, 10)
	x = subtract(x, 3)
	x = add(x, 7)
	result := nestedCalc(5)
	fmt.Println("final x:", x)
	fmt.Println("nested result:", result)
}