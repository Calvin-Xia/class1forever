const PROVINCE_ALIASES = Object.freeze({
    '北京市': '北京',
    '天津市': '天津',
    '上海市': '上海',
    '重庆市': '重庆',
    '内蒙古自治区': '内蒙古',
    '广西壮族自治区': '广西',
    '西藏自治区': '西藏',
    '宁夏回族自治区': '宁夏',
    '新疆维吾尔自治区': '新疆',
    '香港特别行政区': '香港',
    '澳门特别行政区': '澳门'
});

const PROVINCES = new Set('河北 山西 辽宁 吉林 黑龙江 江苏 浙江 安徽 福建 江西 山东 河南 湖北 湖南 广东 海南 四川 贵州 云南 陕西 甘肃 青海 台湾'.split(' '));

// v1 发布按字节重新生成校验，原始登记的序列化规则保持不变。
export function registeredProvince(name) {
    return Object.hasOwn(PROVINCE_ALIASES, name) ? PROVINCE_ALIASES[name] : name;
}

export function provinceKey(name) {
    return name.endsWith('省') && PROVINCES.has(name.slice(0, -1)) ? name.slice(0, -1) : registeredProvince(name);
}

// 地图用杭州，登记可能用杭州市。保留区、县、盟等行政单位，避免跨层次合并。
export function cityKey(name) {
    return name.length > 2 && name.endsWith('市') ? name.slice(0, -1) : name;
}
