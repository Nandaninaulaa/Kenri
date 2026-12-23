package engine

import (
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
)

const maxSimulationSteps = 3660

// Simulation is the deterministic result of walking eligibility across dates.
type Simulation struct {
	From                  string                 `json:"from"`
	To                    string                 `json:"to"`
	Step                  string                 `json:"step"`
	Points                []SimulationPoint      `json:"points"`
	Transitions           []SimulationTransition `json:"transitions"`
	Cliffs                []SimulationCliff      `json:"cliffs"`
	RetroactiveCliffDates []string               `json:"retroactive_cliff_dates"`
	UpcomingCliffDates    []string               `json:"upcoming_cliff_dates"`
}

// SimulationPoint is the outcome on one evaluated date.
type SimulationPoint struct {
	AsOf    string  `json:"as_of"`
	Outcome Outcome `json:"outcome"`
}

// SimulationTransition records an outcome change that takes effect on Date.
type SimulationTransition struct {
	Date        string  `json:"date"`
	FromOutcome Outcome `json:"from_outcome"`
	ToOutcome   Outcome `json:"to_outcome"`
}

// SimulationCliff is a transition that gains or loses eligibility.
// Timing is retroactive when Date is on or before the window start, and
// upcoming when Date is after the window start.
type SimulationCliff struct {
	Date        string  `json:"date"`
	Timing      string  `json:"timing"` // retroactive | upcoming
	Kind        string  `json:"kind"`   // loss | gain
	FromOutcome Outcome `json:"from_outcome"`
	ToOutcome   Outcome `json:"to_outcome"`
}

type simStep struct {
	unit  string // day | week | month | year
	count int
}

// Simulate walks the inclusive date range [from, to] and reports eligibility
// transitions plus retroactive and upcoming cliff dates. The same rulepack,
// inputs, and window always produce the same result.
//
// step accepts values such as "1d", "7d", "1w", "1m", "1y", or a bare day
// count. An empty step means one day. Parameter sunset dates, parameter
// start dates, and the rulepack effective bounds that fall inside the
// window are evaluated even when they do not land on the step grid, so a
// coarse step cannot skip a dated cliff.
func Simulate(rp *Rulepack, in Inputs, from, to, step string) (Simulation, error) {
	compiled, err := Compile(rp)
	if err != nil {
		return Simulation{}, err
	}
	return compiled.Simulate(in, from, to, step)
}

// Simulate runs a compiled rulepack across [from, to].
func (c *CompiledRulepack) Simulate(in Inputs, from, to, step string) (Simulation, error) {
	if _, _, _, err := parseISODate(from); err != nil {
		return Simulation{}, errors.New("from must be YYYY-MM-DD")
	}
	if _, _, _, err := parseISODate(to); err != nil {
		return Simulation{}, errors.New("to must be YYYY-MM-DD")
	}
	if from > to {
		return Simulation{}, errors.New("from must be on or before to")
	}
	parsedStep, err := parseSimStep(step)
	if err != nil {
		return Simulation{}, err
	}
	if err := c.validateInputs(in); err != nil {
		return Simulation{}, err
	}

	dates, err := simulationDates(c.rp, from, to, parsedStep)
	if err != nil {
		return Simulation{}, err
	}

	out := Simulation{
		From:                  from,
		To:                    to,
		Step:                  canonicalSimStep(step, parsedStep),
		Points:                make([]SimulationPoint, 0, len(dates)),
		Transitions:           []SimulationTransition{},
		Cliffs:                []SimulationCliff{},
		RetroactiveCliffDates: []string{},
		UpcomingCliffDates:    []string{},
	}

	var prevOutcome Outcome
	havePrev := false

	// Probe the day before the window so a cliff that lands on `from`
	// is visible as a retroactive change rather than a silent start state.
	if probe, err := addDays(from, -1); err == nil {
		if dec, err := c.Evaluate(in, probe, Options{}); err == nil {
			prevOutcome = dec.Outcome
			havePrev = true
		}
	}

	for _, asOf := range dates {
		dec, err := c.Evaluate(in, asOf, Options{})
		if err != nil {
			return Simulation{}, err
		}
		out.Points = append(out.Points, SimulationPoint{AsOf: asOf, Outcome: dec.Outcome})
		if havePrev && dec.Outcome != prevOutcome {
			tr := SimulationTransition{
				Date:        asOf,
				FromOutcome: prevOutcome,
				ToOutcome:   dec.Outcome,
			}
			out.Transitions = append(out.Transitions, tr)
			if cliff, ok := cliffFromTransition(tr, from); ok {
				out.Cliffs = append(out.Cliffs, cliff)
				if cliff.Timing == "retroactive" {
					out.RetroactiveCliffDates = append(out.RetroactiveCliffDates, cliff.Date)
				} else {
					out.UpcomingCliffDates = append(out.UpcomingCliffDates, cliff.Date)
				}
			}
		}
		prevOutcome = dec.Outcome
		havePrev = true
	}
	return out, nil
}

func cliffFromTransition(tr SimulationTransition, windowStart string) (SimulationCliff, bool) {
	wasEligible := tr.FromOutcome == OutcomeEligible
	nowEligible := tr.ToOutcome == OutcomeEligible
	if wasEligible == nowEligible {
		return SimulationCliff{}, false
	}
	kind := "gain"
	if wasEligible && !nowEligible {
		kind = "loss"
	}
	timing := "upcoming"
	if tr.Date <= windowStart {
		timing = "retroactive"
	}
	return SimulationCliff{
		Date:        tr.Date,
		Timing:      timing,
		Kind:        kind,
		FromOutcome: tr.FromOutcome,
		ToOutcome:   tr.ToOutcome,
	}, true
}

func parseSimStep(step string) (simStep, error) {
	s := strings.TrimSpace(strings.ToLower(step))
	if s == "" {
		return simStep{unit: "day", count: 1}, nil
	}
	if n, err := strconv.Atoi(s); err == nil {
		if n <= 0 {
			return simStep{}, errors.New("step must be a positive day count")
		}
		return simStep{unit: "day", count: n}, nil
	}
	unit := ""
	num := s
	switch {
	case strings.HasSuffix(s, "day") || strings.HasSuffix(s, "days"):
		unit = "day"
		num = strings.TrimSuffix(strings.TrimSuffix(s, "days"), "day")
	case strings.HasSuffix(s, "week") || strings.HasSuffix(s, "weeks"):
		unit = "week"
		num = strings.TrimSuffix(strings.TrimSuffix(s, "weeks"), "week")
	case strings.HasSuffix(s, "month") || strings.HasSuffix(s, "months"):
		unit = "month"
		num = strings.TrimSuffix(strings.TrimSuffix(s, "months"), "month")
	case strings.HasSuffix(s, "year") || strings.HasSuffix(s, "years"):
		unit = "year"
		num = strings.TrimSuffix(strings.TrimSuffix(s, "years"), "year")
	case strings.HasSuffix(s, "d"):
		unit = "day"
		num = strings.TrimSuffix(s, "d")
	case strings.HasSuffix(s, "w"):
		unit = "week"
		num = strings.TrimSuffix(s, "w")
	case strings.HasSuffix(s, "m"):
		unit = "month"
		num = strings.TrimSuffix(s, "m")
	case strings.HasSuffix(s, "y"):
		unit = "year"
		num = strings.TrimSuffix(s, "y")
	default:
		return simStep{}, fmt.Errorf("unsupported step %q", step)
	}
	num = strings.TrimSpace(num)
	count := 1
	if num != "" {
		n, err := strconv.Atoi(num)
		if err != nil || n <= 0 {
			return simStep{}, fmt.Errorf("unsupported step %q", step)
		}
		count = n
	}
	return simStep{unit: unit, count: count}, nil
}

func canonicalSimStep(raw string, parsed simStep) string {
	if strings.TrimSpace(raw) == "" {
		return "1d"
	}
	return strings.TrimSpace(raw)
}

func simulationDates(rp *Rulepack, from, to string, step simStep) ([]string, error) {
	seen := map[string]struct{}{}
	add := func(date string) {
		if _, _, _, err := parseISODate(date); err != nil {
			return
		}
		if date >= from && date <= to {
			seen[date] = struct{}{}
		}
	}

	cursor := from
	for i := 0; i < maxSimulationSteps; i++ {
		if cursor > to {
			break
		}
		add(cursor)
		if cursor == to {
			break
		}
		next, err := advanceDate(cursor, step)
		if err != nil {
			// The requested window is already valid. A step that would leave
			// the supported calendar, including 9999-12-31 plus one day,
			// should finish at `to` rather than reject the simulation.
			add(to)
			break
		}
		if next <= cursor {
			return nil, errors.New("step did not advance the simulation date")
		}
		cursor = next
		if i == maxSimulationSteps-1 && cursor <= to {
			return nil, fmt.Errorf("simulation exceeds %d steps", maxSimulationSteps)
		}
	}
	add(to)

	add(rp.Effective.From)
	if rp.Effective.To != nil {
		add(*rp.Effective.To)
		if next, err := addDays(*rp.Effective.To, 1); err == nil {
			add(next)
		}
	}
	for _, p := range rp.Parameters {
		for _, pv := range p.Values {
			if pv.From != "" {
				add(pv.From)
			}
			if pv.To != "" {
				add(pv.To)
				if next, err := addDays(pv.To, 1); err == nil {
					add(next)
				}
			}
		}
	}

	out := make([]string, 0, len(seen))
	for d := range seen {
		out = append(out, d)
	}
	sort.Strings(out)
	return out, nil
}

func advanceDate(iso string, step simStep) (string, error) {
	switch step.unit {
	case "day":
		return addDays(iso, step.count)
	case "week":
		return addDays(iso, step.count*7)
	case "month":
		return addMonths(iso, step.count)
	case "year":
		return addMonths(iso, step.count*12)
	default:
		return "", fmt.Errorf("unsupported step unit %q", step.unit)
	}
}

func addDays(iso string, days int) (string, error) {
	y, m, d, err := parseISODate(iso)
	if err != nil {
		return "", err
	}
	n := daysSinceEpoch(y, m, d) + days
	yy, mm, dd := epochDaysToDate(n)
	if yy < 1 || yy > 9999 {
		return "", fmt.Errorf("date %q offset by %d days is out of range", iso, days)
	}
	return formatISODate(yy, mm, dd), nil
}

func addMonths(iso string, months int) (string, error) {
	y, m, d, err := parseISODate(iso)
	if err != nil {
		return "", err
	}
	total := y*12 + (m - 1) + months
	if total < 12 || total > 9999*12+11 {
		return "", fmt.Errorf("date %q offset by %d months is out of range", iso, months)
	}
	ny := total / 12
	nm := total%12 + 1
	dim := daysInMonth(ny, nm)
	if d > dim {
		d = dim
	}
	return formatISODate(ny, nm, d), nil
}

func formatISODate(y, m, d int) string {
	return fmt.Sprintf("%04d-%02d-%02d", y, m, d)
}

// daysSinceEpoch counts days from 1970-01-01 using a civil calendar so
// simulation never depends on the process timezone or a wall clock.
func daysSinceEpoch(y, m, d int) int {
	if m <= 2 {
		y--
	}
	era := y
	if y < 0 {
		era = y - 399
	}
	era /= 400
	yoe := y - era*400
	mp := m + 9
	if m > 2 {
		mp = m - 3
	}
	doy := (153*mp+2)/5 + d - 1
	doe := yoe*365 + yoe/4 - yoe/100 + doy
	return era*146097 + doe - 719468
}

func epochDaysToDate(n int) (int, int, int) {
	n += 719468
	era := n
	if n < 0 {
		era = n - 146096
	}
	era /= 146097
	doe := n - era*146097
	yoe := (doe - doe/1460 + doe/36524 - doe/146096) / 365
	y := yoe + era*400
	doy := doe - (365*yoe + yoe/4 - yoe/100)
	mp := (5*doy + 2) / 153
	d := doy - (153*mp+2)/5 + 1
	m := mp + 3
	if mp >= 10 {
		m = mp - 9
		y++
	}
	return y, m, d
}
