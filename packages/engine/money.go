package engine

import (
	"fmt"
	"math"
	"math/big"
	"strconv"
	"strings"
)

// Money represents an exact minor-unit monetary amount with an ISO 4217 currency code.
type Money struct {
	Amount   int64  `json:"amount"`
	Currency string `json:"currency"`
}

// Decimal represents a fixed-point decimal value scaled by 10^Scale (no IEEE-754 floats).
type Decimal struct {
	Scaled int64 `json:"scaled"`
	Scale  int   `json:"scale"`
}

// CompareMoney compares two Money values and returns an error on currency mismatch (ADR-0004).
func CompareMoney(a, b Money) (int, error) {
	if strings.TrimSpace(a.Currency) == "" || strings.TrimSpace(b.Currency) == "" {
		return 0, fmt.Errorf("missing currency code")
	}
	if !strings.EqualFold(a.Currency, b.Currency) {
		return 0, fmt.Errorf("currency mismatch: %s vs %s", a.Currency, b.Currency)
	}
	switch {
	case a.Amount < b.Amount:
		return -1, nil
	case a.Amount > b.Amount:
		return 1, nil
	default:
		return 0, nil
	}
}

// MaxDecimalScale bounds authored decimal literals so scaled values stay in int64.
const MaxDecimalScale = 9

// ParseDecimal parses a fixed-point literal such as "12", "12.5" or ".5"
// into a Decimal. It never goes through float64, so 0.1 stays exact.
func ParseDecimal(s string) (Decimal, error) {
	if s == "" {
		return Decimal{}, fmt.Errorf("empty decimal literal")
	}
	intPart, fracPart, hasDot := strings.Cut(s, ".")
	if strings.Contains(fracPart, ".") {
		return Decimal{}, fmt.Errorf("malformed decimal literal %q", s)
	}
	if hasDot && fracPart == "" {
		return Decimal{}, fmt.Errorf("malformed decimal literal %q: digits required after '.'", s)
	}
	if intPart == "" && fracPart == "" {
		return Decimal{}, fmt.Errorf("malformed decimal literal %q", s)
	}
	for _, part := range []string{intPart, fracPart} {
		for _, r := range part {
			if r < '0' || r > '9' {
				return Decimal{}, fmt.Errorf("malformed decimal literal %q", s)
			}
		}
	}
	if len(fracPart) > MaxDecimalScale {
		return Decimal{}, fmt.Errorf("decimal literal %q exceeds max scale %d", s, MaxDecimalScale)
	}
	digits := strings.TrimLeft(intPart+fracPart, "0")
	if digits == "" {
		return Decimal{Scaled: 0, Scale: 0}, nil
	}
	scaled, ok := new(big.Int).SetString(digits, 10)
	if !ok || !scaled.IsInt64() {
		return Decimal{}, fmt.Errorf("decimal literal %q out of range", s)
	}
	return Decimal{Scaled: scaled.Int64(), Scale: len(fracPart)}.Normalize(), nil
}

// Normalize strips trailing fractional zeros (1.50 -> 1.5, 3.0 -> 3).
func (d Decimal) Normalize() Decimal {
	for d.Scale > 0 && d.Scaled%10 == 0 {
		d.Scaled /= 10
		d.Scale--
	}
	if d.Scaled == 0 {
		d.Scale = 0
	}
	return d
}

// Neg returns -d.
func (d Decimal) Neg() (Decimal, error) {
	if d.Scaled == math.MinInt64 {
		return Decimal{}, fmt.Errorf("decimal negation overflow")
	}
	return Decimal{Scaled: -d.Scaled, Scale: d.Scale}, nil
}

// String renders the exact fixed-point value, e.g. Decimal{15, 1} -> "1.5".
func (d Decimal) String() string {
	d = d.Normalize()
	if d.Scale == 0 {
		return strconv.FormatInt(d.Scaled, 10)
	}
	sign := ""
	scaled := d.Scaled
	if scaled < 0 {
		sign, scaled = "-", -scaled
	}
	digits := strconv.FormatInt(scaled, 10)
	for len(digits) <= d.Scale {
		digits = "0" + digits
	}
	return sign + digits[:len(digits)-d.Scale] + "." + digits[len(digits)-d.Scale:]
}

func decimalFromInt(v int64) Decimal { return Decimal{Scaled: v, Scale: 0} }

// toDecimal converts int/int64/Decimal expression values; floats are
// rejected so authored decimals never pick up binary rounding drift.
func toDecimal(v any) (Decimal, bool) {
	switch n := v.(type) {
	case Decimal:
		return n.Normalize(), true
	case int:
		return decimalFromInt(int64(n)), true
	case int64:
		return decimalFromInt(n), true
	default:
		return Decimal{}, false
	}
}

func pow10(n int) *big.Int {
	return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(n)), nil)
}

func (d Decimal) scaledAt(scale int) *big.Int {
	return new(big.Int).Mul(big.NewInt(d.Scaled), pow10(scale-d.Scale))
}

func decimalFromBig(scaled *big.Int, scale int) (Decimal, error) {
	if !scaled.IsInt64() {
		return Decimal{}, fmt.Errorf("decimal result out of range")
	}
	return Decimal{Scaled: scaled.Int64(), Scale: scale}.Normalize(), nil
}

// CompareDecimal returns -1, 0 or 1 comparing exact fixed-point values.
func CompareDecimal(a, b Decimal) int {
	scale := max(a.Scale, b.Scale)
	return a.scaledAt(scale).Cmp(b.scaledAt(scale))
}

// AddDecimal / SubDecimal / MulDecimal are exact; results that would
// overflow the int64 scaled representation return an error instead of wrapping.
func AddDecimal(a, b Decimal) (Decimal, error) {
	scale := max(a.Scale, b.Scale)
	return decimalFromBig(new(big.Int).Add(a.scaledAt(scale), b.scaledAt(scale)), scale)
}

func SubDecimal(a, b Decimal) (Decimal, error) {
	neg, err := b.Neg()
	if err != nil {
		return Decimal{}, err
	}
	return AddDecimal(a, neg)
}

func MulDecimal(a, b Decimal) (Decimal, error) {
	prod := new(big.Int).Mul(big.NewInt(a.Scaled), big.NewInt(b.Scaled))
	return decimalFromBig(prod, a.Scale+b.Scale)
}

// DivDecimal divides exactly when the quotient terminates within
// MaxDecimalScale fractional digits; otherwise it rounds half-to-even
// at MaxDecimalScale digits rather than using float64.
func DivDecimal(a, b Decimal) (Decimal, error) {
	if b.Scaled == 0 {
		return Decimal{}, fmt.Errorf("division by zero")
	}
	// value = a.Scaled/b.Scaled * 10^(b.Scale-a.Scale); compute at target scale.
	target := MaxDecimalScale
	num := new(big.Int).Mul(big.NewInt(a.Scaled), pow10(b.Scale+target))
	den := new(big.Int).Mul(big.NewInt(b.Scaled), pow10(a.Scale))
	q, r := new(big.Int).QuoRem(num, den, new(big.Int))
	// Round half-to-even on the remainder (sign-aware via absolute values).
	twice := new(big.Int).Mul(new(big.Int).Abs(r), big.NewInt(2))
	cmp := twice.Cmp(new(big.Int).Abs(den))
	if cmp > 0 || (cmp == 0 && q.Bit(0) == 1) {
		if (num.Sign() < 0) != (den.Sign() < 0) {
			q.Sub(q, big.NewInt(1))
		} else {
			q.Add(q, big.NewInt(1))
		}
	}
	return decimalFromBig(q, target)
}

// decimalArith applies + - * / to two expression values. Whole-number
// results come back as int64 so existing integer expressions keep their type.
func decimalArith(op string, lv, rv any) (any, error) {
	a, aok := toDecimal(lv)
	b, bok := toDecimal(rv)
	if !aok || !bok {
		return nil, fmt.Errorf("arithmetic %s requires numbers", op)
	}
	var (
		res Decimal
		err error
	)
	switch op {
	case "+":
		res, err = AddDecimal(a, b)
	case "-":
		res, err = SubDecimal(a, b)
	case "*":
		res, err = MulDecimal(a, b)
	case "/":
		res, err = DivDecimal(a, b)
	default:
		return nil, fmt.Errorf("unsupported operator %s", op)
	}
	if err != nil {
		return nil, err
	}
	if res.Scale == 0 {
		return res.Scaled, nil
	}
	return res, nil
}
