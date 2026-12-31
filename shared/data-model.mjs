import { cityKey, provinceKey, registeredProvince } from './regions.mjs';

const REQUIRED_FIELDS = ['name', 'school', 'city', 'province'];

export const DATA_KEYS = Object.freeze({
    raw: 'students:raw:v1',
    public: 'students:public:v1'
});

export const DATA_VERSION = 'v1';

function normalizeText(value, fieldName, contextLabel) {
    if (typeof value !== 'string') {
        throw new TypeError(`${contextLabel} field \"${fieldName}\" must be a string.`);
    }

    const normalized = value.trim().replace(/\s+/g, ' ');
    if (!normalized) {
        throw new Error(`${contextLabel} field \"${fieldName}\" cannot be empty.`);
    }

    return normalized;
}

export function normalizeProvince(value, contextLabel = 'province') {
    const normalized = normalizeText(value, 'province', contextLabel);
    return registeredProvince(normalized);
}

export function normalizeStudent(record, index = 0) {
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
        throw new TypeError(`Student #${index + 1} must be an object.`);
    }

    for (const fieldName of REQUIRED_FIELDS) {
        if (!(fieldName in record)) {
            throw new Error(`Student #${index + 1} is missing required field \"${fieldName}\".`);
        }
    }

    return {
        name: normalizeText(record.name, 'name', `Student #${index + 1}`),
        school: normalizeText(record.school, 'school', `Student #${index + 1}`),
        city: normalizeText(record.city, 'city', `Student #${index + 1}`),
        province: normalizeProvince(record.province, `Student #${index + 1}`)
    };
}

export function normalizeStudents(records) {
    if (!Array.isArray(records)) {
        throw new TypeError('Students data must be an array.');
    }

    return records.map((record, index) => normalizeStudent(record, index));
}

export function buildPublicDataset(students) {
    const provinces = Object.create(null);
    let cities = 0;
    for (const student of students) {
        const { province, city } = student;
        const summary = provinces[province] ??= { count: 0, cities: Object.create(null) };
        summary.count++;
        if (!summary.cities[city]) cities++;
        summary.cities[city] = (summary.cities[city] || 0) + 1;
    }

    return {
        version: DATA_VERSION,
        generatedAt: new Date().toISOString(),
        stats: {
            total: students.length,
            provinces: Object.keys(provinces).length,
            cities
        },
        provinces
    };
}

export function filterStudentsByRegion(students, region) {
    const province = provinceKey(normalizeProvince(region.province, 'query'));
    const city = region.city ? cityKey(normalizeText(region.city, 'city', 'query')) : null;
    return students.filter(student => provinceKey(student.province) === province && (!city || cityKey(student.city) === city));
}

export function sortPeople(people) {
    return [...people].sort((left, right) => {
        const cityDiff = left.city.localeCompare(right.city, 'zh-CN');
        if (cityDiff !== 0) {
            return cityDiff;
        }

        const schoolDiff = left.school.localeCompare(right.school, 'zh-CN');
        if (schoolDiff !== 0) {
            return schoolDiff;
        }

        return left.name.localeCompare(right.name, 'zh-CN');
    });
}
