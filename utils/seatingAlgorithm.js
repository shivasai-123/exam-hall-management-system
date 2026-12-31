/**
 * Pure utilities for Phase 1 Core Exam Engine:
 * - Student eligibility matching (departments, year/semester, sections)
 * - Time & eligibility conflict detection
 * - Hall grid dimension calculation
 * - Smart seating algorithms (alternate_branch, random, sequential, zigzag)
 * - Adjacent same-branch conflict analysis
 */

function cleanUpper(val) {
    return String(val ?? '').trim().toUpperCase();
}

/**
 * Splits a comma-separated string or array into unique, trimmed, uppercase tokens.
 * Returns [] if empty (meaning "ALL").
 */
function parseTargetList(input) {
    if (!input) return [];
    const items = Array.isArray(input) ? input : String(input).split(',');
    return [...new Set(items.map(cleanUpper).filter(Boolean))];
}

/**
 * Normalizes a target list back to a canonical CSV string for DB storage.
 */
function formatTargetList(input) {
    return parseTargetList(input).join(', ');
}

/**
 * Two comma-separated target filters overlap if either is empty ("ALL")
 * or they share at least one value.
 */
function targetListsOverlap(listAStr, listBStr) {
    const a = parseTargetList(listAStr);
    const b = parseTargetList(listBStr);
    if (a.length === 0 || b.length === 0) return true;
    const setB = new Set(b);
    return a.some((item) => setB.has(item));
}

/**
 * Checks whether two exams overlap in date and time.
 * Adjacent times like 09:00-11:00 and 11:00-13:00 do NOT overlap.
 */
function isTimeOverlap(examA, examB) {
    if (!examA || !examB) return false;
    if (examA.exam_date !== examB.exam_date) return false;
    return examA.start_time < examB.end_time && examA.end_time > examB.start_time;
}

/**
 * Checks whether two exams target overlapping student cohorts.
 */
function isEligibilityOverlap(examA, examB) {
    return (
        targetListsOverlap(examA.target_departments, examB.target_departments) &&
        targetListsOverlap(examA.target_year, examB.target_year) &&
        targetListsOverlap(examA.target_section, examB.target_section)
    );
}

/**
 * Filters students who are eligible for the given exam based on
 * target_departments, target_year, and target_section (blank = ALL).
 */
function filterEligibleStudents(students, exam) {
    const depts = new Set(parseTargetList(exam.target_departments));
    const years = new Set(parseTargetList(exam.target_year));
    const sections = new Set(parseTargetList(exam.target_section));

    return students.filter((st) => {
        if (depts.size > 0 && !depts.has(cleanUpper(st.department))) return false;
        if (years.size > 0 && !years.has(cleanUpper(st.year_semester))) return false;
        if (sections.size > 0 && !sections.has(cleanUpper(st.section || 'A'))) return false;
        return true;
    });
}

/**
 * Determines 2D grid dimensions (rows x cols) for a hall.
 * Ensures rows * cols >= capacity.
 */
function computeHallDimensions(hall) {
    const capacity = Math.max(1, Number(hall.capacity) || 1);
    let rows = Number(hall.rows) || 0;
    let cols = Number(hall.cols) || 0;

    if (rows > 0 && cols > 0 && rows * cols >= capacity) {
        return { rows, cols, capacity };
    }
    if (cols > 0) {
        return { rows: Math.ceil(capacity / cols), cols, capacity };
    }
    if (rows > 0) {
        return { rows, cols: Math.ceil(capacity / rows), capacity };
    }

    // Default layout: visually balanced ~3:2 width:height grid (capped at 10 cols)
    cols = Math.min(10, Math.max(1, Math.ceil(Math.sqrt(capacity * 1.4))));
    rows = Math.ceil(capacity / cols);
    return { rows, cols, capacity };
}

/**
 * Counts orthogonal (left/right and front/back) neighbor pairs within the same hall
 * that share the same department.
 */
function countAdjacentConflicts(seats) {
    const byHall = new Map();
    for (const s of seats) {
        const key = s.hall_id;
        if (!byHall.has(key)) byHall.set(key, new Map());
        byHall.get(key).set(`${s.seat_row},${s.seat_col}`, cleanUpper(s.department));
    }

    let conflicts = 0;
    const conflictCoords = new Set();

    for (const [hallId, grid] of byHall.entries()) {
        for (const [coord, dept] of grid.entries()) {
            const [r, c] = coord.split(',').map(Number);
            // Check right neighbor and back neighbor so each pair is counted once
            for (const [nr, nc] of [[r, c + 1], [r + 1, c]]) {
                const nKey = `${nr},${nc}`;
                if (grid.has(nKey) && grid.get(nKey) === dept) {
                    conflicts++;
                    conflictCoords.add(`${hallId}:${r},${c}`);
                    conflictCoords.add(`${hallId}:${nr},${nc}`);
                }
            }
        }
    }

    return { count: conflicts, conflictKeys: conflictCoords };
}

/**
 * Fisher-Yates shuffle (returns a new array).
 */
function shuffleArray(items) {
    const arr = items.slice();
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

/**
 * Builds seat coordinates for a hall in row-major or snake (zigzag) order,
 * capped at hall capacity.
 */
function buildSeatPositions(hall, zigzag = false) {
    const { rows, cols, capacity } = computeHallDimensions(hall);
    const positions = [];
    for (let r = 1; r <= rows && positions.length < capacity; r++) {
        if (zigzag && r % 2 === 0) {
            for (let c = cols; c >= 1 && positions.length < capacity; c--) {
                positions.push({ row: r, col: c });
            }
        } else {
            for (let c = 1; c <= cols && positions.length < capacity; c++) {
                positions.push({ row: r, col: c });
            }
        }
    }
    return { rows, cols, capacity, positions };
}

/**
 * Anti-cheating greedy branch-mixing placement across a 2D hall grid.
 * At each seat (r, c), chooses from the largest remaining branch whose dept
 * differs from left (r, c-1) and front (r-1, c) neighbors.
 * Falls back gracefully when strict separation is mathematically impossible.
 */
function fillAlternateBranch(buckets, orderedDepts, positions) {
    const grid = new Map();
    const placed = [];

    const hasRemaining = () => orderedDepts.some((d) => buckets.get(d).length > 0);
    const sortByRemaining = () => orderedDepts
        .filter((d) => buckets.get(d).length > 0)
        .sort((a, b) => buckets.get(b).length - buckets.get(a).length || a.localeCompare(b));

    for (const pos of positions) {
        if (!hasRemaining()) break;
        const leftDept = grid.get(`${pos.row},${pos.col - 1}`) || null;
        const frontDept = grid.get(`${pos.row - 1},${pos.col}`) || null;
        const rightDept = grid.get(`${pos.row},${pos.col + 1}`) || null;
        const backDept = grid.get(`${pos.row + 1},${pos.col}`) || null;

        const candidates = sortByRemaining();
        // Priority 1: differs from ALL orthogonal neighbors already placed
        let chosenDept = candidates.find(
            (d) => d !== leftDept && d !== frontDept && d !== rightDept && d !== backDept
        );
        // Priority 2: differs from left & front
        if (!chosenDept) {
            chosenDept = candidates.find((d) => d !== leftDept && d !== frontDept);
        }
        // Priority 3: differs from at least left neighbor
        if (!chosenDept) {
            chosenDept = candidates.find((d) => d !== leftDept);
        }
        // Priority 4: differs from at least front neighbor
        if (!chosenDept) {
            chosenDept = candidates.find((d) => d !== frontDept);
        }
        // Priority 5: largest remaining bucket (unavoidable conflict)
        if (!chosenDept) {
            chosenDept = candidates[0];
        }

        const student = buckets.get(chosenDept).shift();
        grid.set(`${pos.row},${pos.col}`, chosenDept);
        placed.push({ pos, student });
    }
    return placed;
}

const VALID_MODES = ['alternate_branch', 'random', 'sequential', 'zigzag'];

/**
 * Allocates eligible students into selected halls using the requested mode.
 * Returns { placements, hallsUsed, adjacentConflicts, mode }.
 */
function allocateHallSeats(students, halls, mode = 'alternate_branch') {
    const safeMode = VALID_MODES.includes(mode) ? mode : 'alternate_branch';
    const placements = [];
    const hallsUsed = [];

    if (safeMode === 'alternate_branch') {
        const sortedStudents = students.slice().sort(
            (a, b) => cleanUpper(a.roll_no).localeCompare(cleanUpper(b.roll_no))
        );
        const buckets = new Map();
        for (const st of sortedStudents) {
            const dept = cleanUpper(st.department) || 'GENERAL';
            if (!buckets.has(dept)) buckets.set(dept, []);
            buckets.get(dept).push(st);
        }
        const orderedDepts = [...buckets.keys()].sort();

        for (const hall of halls) {
            if (!orderedDepts.some((d) => buckets.get(d).length > 0)) break;
            const { rows, cols, positions } = buildSeatPositions(hall, false);
            const hallPlaced = fillAlternateBranch(buckets, orderedDepts, positions);
            if (hallPlaced.length === 0) continue;

            hallsUsed.push({ hall, rows, cols, count: hallPlaced.length });
            for (const { pos, student } of hallPlaced) {
                placements.push({
                    hall_id: hall.id,
                    hall_name: hall.hall_name,
                    seat_row: pos.row,
                    seat_col: pos.col,
                    seat_number: `${hall.hall_name}-R${pos.row}C${pos.col}`,
                    student
                });
            }
        }
    } else {
        const ordered = safeMode === 'random'
            ? shuffleArray(students)
            : students.slice().sort((a, b) => cleanUpper(a.roll_no).localeCompare(cleanUpper(b.roll_no)));

        let idx = 0;
        for (const hall of halls) {
            if (idx >= ordered.length) break;
            const { rows, cols, positions } = buildSeatPositions(hall, safeMode === 'zigzag');
            let filled = 0;
            for (const pos of positions) {
                if (idx >= ordered.length) break;
                const student = ordered[idx++];
                filled++;
                placements.push({
                    hall_id: hall.id,
                    hall_name: hall.hall_name,
                    seat_row: pos.row,
                    seat_col: pos.col,
                    seat_number: `${hall.hall_name}-R${pos.row}C${pos.col}`,
                    student
                });
            }
            if (filled > 0) {
                hallsUsed.push({ hall, rows, cols, count: filled });
            }
        }
    }

    const flatForConflicts = placements.map((p) => ({
        hall_id: p.hall_id,
        seat_row: p.seat_row,
        seat_col: p.seat_col,
        department: p.student.department
    }));
    const conflictStats = countAdjacentConflicts(flatForConflicts);

    return {
        mode: safeMode,
        placements,
        hallsUsed,
        adjacentConflicts: conflictStats.count
    };
}

module.exports = {
    VALID_MODES,
    cleanUpper,
    parseTargetList,
    formatTargetList,
    targetListsOverlap,
    isTimeOverlap,
    isEligibilityOverlap,
    filterEligibleStudents,
    computeHallDimensions,
    countAdjacentConflicts,
    allocateHallSeats
};
